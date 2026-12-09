// /api/mcp - Etap V Karta C: MCP server (Streamable HTTP) for AI assistants.
// Tools: search_events, get_seats, reserve_seat, get_reservation. The assistant can reserve a
// seat but never pay: reserve_seat returns a paymentUrl the user opens to pay with Stripe.
// Auth is the partner key (Authorization: Bearer <key>) and every MCP request counts against
// the same 60 req/min budget as the partner REST API. All tools call partner-service, the
// same logic the REST API uses.
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import { authenticatePartner, describeServiceError, Partner } from "@/app/lib/partner-auth";
import {
  getEventSeats,
  getPartnerReservation,
  reserveSeat,
  schedulePartnerSweep,
  searchEvents,
} from "@/app/lib/partner-service";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(data: Record<string, unknown>, summary?: string): ToolResult {
  const json = JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text: summary ? `${summary}\n\n${json}` : json }],
    structuredContent: data,
  };
}

function fail(code: string, message: string): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
    structuredContent: { error: { code, message } },
    isError: true,
  };
}

async function run(context: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    const known = describeServiceError(error);
    if (known) return fail(known.code, known.message);
    console.error(`[mcp] ${context}:`, error);
    return fail("internal_error", "Internal server error");
  }
}

// The MCP SDK hands tools the original HTTP request as ctx.http.req.
interface ToolContext {
  http?: { authInfo?: { clientId: string }; req?: Request };
}

function partnerFrom(ctx: ToolContext): Partner {
  const partnerId = ctx.http?.authInfo?.clientId;
  // The route-level check below rejects unauthenticated requests before MCP runs at all.
  if (!partnerId) throw new Error("Unauthenticated MCP request reached a tool");
  return { id: partnerId };
}

/**
 * Where the user pays: the configured public domain (APP_BASE_URL, set in production), else the
 * host this request came in on (previews, local dev).
 */
function publicOrigin(request: Request | undefined): string {
  const configured = process.env.APP_BASE_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (request) {
    const forwardedHost = request.headers.get("x-forwarded-host");
    if (forwardedHost) {
      const proto = request.headers.get("x-forwarded-proto") ?? "https";
      return `${proto.split(",")[0].trim()}://${forwardedHost.split(",")[0].trim()}`;
    }
    return new URL(request.url).origin;
  }
  return "http://localhost:3000";
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const EVENT_ID = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64);
const SEAT_ID = z.string().regex(/^[A-Z][1-9][0-9]?$/, "Seat id like A5");

const mcpHandler = createMcpHandler(
  (server) => {
    server.registerTool(
      "search_events",
      {
        title: "Search screenings",
        description:
          "Search cinema screenings (events). All filters are optional. Dates are calendar days in the cinema's time zone (Europe/Warsaw), format YYYY-MM-DD. " +
          "Returns eventId, title, start time (ISO, UTC), hall, price in grosze (priceMinor, 3200 = 32 zł) and the number of free seats.",
        inputSchema: z.object({
          query: z.string().max(100).optional().describe("Words to match in title, genre, hall or description"),
          date: DATE.optional().describe("Exact day of the screening"),
          dateFrom: DATE.optional().describe("First day of a date range (inclusive)"),
          dateTo: DATE.optional().describe("Last day of a date range (inclusive)"),
          onlyAvailable: z.boolean().optional().describe("Skip sold-out screenings"),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) =>
        run("search_events", async () => {
          const events = await searchEvents(args);
          return ok(
            { events, today: new Date().toISOString() },
            events.length === 0 ? "No screenings match these filters." : `${events.length} screening(s) found.`
          );
        })
    );

    server.registerTool(
      "get_seats",
      {
        title: "Get free seats",
        description:
          "List free and taken seats for one screening. Seat ids are a row letter and a number, e.g. A5.",
        inputSchema: z.object({ eventId: EVENT_ID.describe("eventId from search_events") }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ eventId }) => run("get_seats", async () => ok({ ...(await getEventSeats(eventId)) }))
    );

    server.registerTool(
      "reserve_seat",
      {
        title: "Reserve a seat",
        description:
          "Hold one seat for the user for a limited time (see expiresAt). This does NOT buy the ticket and you cannot pay: " +
          "give the user the returned paymentUrl so they pay themselves. Unpaid reservations expire and the seat goes back on sale.",
        inputSchema: z.object({
          eventId: EVENT_ID,
          seatId: SEAT_ID,
          customerName: z.string().min(2).max(100).describe("Full name of the person the ticket is for"),
          email: z.string().email().max(254).describe("User's e-mail address"),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (args, ctx) =>
        run("reserve_seat", async () => {
          const partner = partnerFrom(ctx as ToolContext);
          const { reservationId, expiresAt } = await reserveSeat(
            partner,
            { ...args, email: args.email.trim().toLowerCase(), customerName: args.customerName.trim() },
            "mcp"
          );
          const origin = publicOrigin((ctx as ToolContext).http?.req);
          const paymentUrl = `${origin}/reservations/${encodeURIComponent(reservationId)}`;
          return ok(
            { reservationId, expiresAt, paymentUrl },
            `Seat ${args.seatId} is held until ${expiresAt}. The user must open the paymentUrl and pay before then.`
          );
        })
    );

    server.registerTool(
      "get_reservation",
      {
        title: "Check a reservation",
        description:
          "Status of a reservation made with reserve_seat: held (waiting for payment), paid (code is the ticket code) or expired.",
        inputSchema: z.object({ reservationId: z.string().uuid() }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ reservationId }, ctx) =>
        run("get_reservation", async () => {
          const partner = partnerFrom(ctx as ToolContext);
          return ok({ reservationId, ...(await getPartnerReservation(partner, reservationId)) });
        })
    );
  },
  {
    serverInfo: { name: "kino-gwiazda", version: "1.0.0" },
    instructions:
      "Cinema ticket booking for Kino Gwiazda. Find screenings with search_events, show free seats with get_seats, " +
      "hold a seat with reserve_seat and hand the user the paymentUrl - you cannot pay yourself. Prices are in grosze (1/100 PLN).",
  }
);

// The partner key was already checked below; this only hands the partner id to the tools.
const authedHandler = withMcpAuth(mcpHandler, (_req, token) =>
  token ? { token, clientId: _req.headers.get("x-partner-id") ?? "", scopes: [] } : undefined
);

async function handler(request: Request): Promise<Response> {
  const auth = await authenticatePartner(request);
  if (!auth.ok) return auth.response;
  schedulePartnerSweep();

  // Pass the resolved partner id on a header we set ourselves (any client-sent value is dropped).
  const headers = new Headers(request.headers);
  headers.set("x-partner-id", auth.partner.id);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const forwarded = new Request(request.url, {
    method: request.method,
    headers,
    body: hasBody ? await request.text() : undefined,
  });
  return authedHandler(forwarded);
}

export { handler as GET, handler as POST, handler as DELETE };
