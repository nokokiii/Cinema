// Etap V: MCP server for AI assistants acting for a partner. Four tools; the assistant can
// look up and reserve, but can't pay - reserve_seat returns a paymentUrl the customer opens.
// Each tool is a thin adapter over the same partner service as the REST API, so ownership,
// validation and error codes are identical; tool errors come back as `isError: true` results
// whose text is the same `{ error: { code, message } }` JSON the REST API returns.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCachedEventById, getCachedEvents } from "../cached-events";
import { buildEventDetail } from "../event-detail";
import { getAppBaseUrl } from "../email";
import { getEventPriceMinor, getTakenSeats } from "../events-service";
import { MAX_SEATS_PER_RESERVATION } from "../seats";
import type { EventDocument } from "../types";
import { PartnerError, partnerErrorBody, toPartnerError } from "./errors";
import {
  buildPaymentUrl,
  createPartnerReservation,
  getPartnerReservation,
  parsePartnerReservationInput,
} from "./service";

interface ToolContext {
  http?: { authInfo?: { clientId?: string }; req?: Request };
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

async function run(ctx: ToolContext, body: (partnerId: string) => Promise<unknown>): Promise<ToolResult> {
  try {
    const partnerId = ctx.http?.authInfo?.clientId;
    if (!partnerId) throw new PartnerError(401, "unauthorized", "Missing or invalid API key");
    return ok(await body(partnerId));
  } catch (error) {
    const partnerError = toPartnerError(error);
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(partnerErrorBody(partnerError.code, partnerError.message)) }],
    };
  }
}

function warsawDate(iso: string): string {
  return new Date(iso).toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
}

function eventSummary(event: EventDocument, takenSeats: string[]) {
  const taken = new Set(takenSeats);
  const freeSeats = event.seats.filter((seat) => !taken.has(seat)).length;
  return {
    eventId: event._id,
    title: event.title,
    startsAt: event.startsAt,
    localDate: warsawDate(event.startsAt),
    hall: event.hall,
    genre: event.genre,
    durationMinutes: event.durationMinutes,
    priceMinor: getEventPriceMinor(event),
    currency: "PLN",
    totalSeats: event.seats.length,
    freeSeats,
    soldOut: freeSeats === 0,
  };
}

export const MCP_TOOL_NAMES = ["search_events", "get_seats", "reserve_seat", "get_reservation"] as const;

export function registerCinemaTools(server: McpServer): void {
  server.registerTool(
    "search_events",
    {
      title: "Search screenings",
      description:
        "Find cinema screenings. Optional `query` matches title, genre or hall (case-insensitive); optional `date` (YYYY-MM-DD, Europe/Warsaw) keeps one day. Returns each screening with its eventId, start time, price and number of free seats.",
      inputSchema: z.object({
        query: z.string().trim().max(100).optional().describe("Text to look for in title, genre or hall"),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
          .optional()
          .describe("Screening day, YYYY-MM-DD in Polish time"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, date }, ctx) =>
      run(ctx as ToolContext, async () => {
        const needle = query?.toLowerCase();
        const events = (await getCachedEvents()).filter((event) => {
          if (date && warsawDate(event.startsAt) !== date) return false;
          if (!needle) return true;
          return [event.title, event.genre, event.hall, event.description].some((field) =>
            field?.toLowerCase().includes(needle)
          );
        });
        const results = await Promise.all(
          events.map(async (event) => eventSummary(event, await getTakenSeats(event._id)))
        );
        results.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
        return { count: results.length, events: results };
      })
  );

  server.registerTool(
    "get_seats",
    {
      title: "Check free seats",
      description:
        "List free and taken seats for one screening (by eventId from search_events). Seat ids are row letter + number, e.g. A1.",
      inputSchema: z.object({ eventId: z.string().min(1).max(64).describe("Screening id from search_events") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ eventId }, ctx) =>
      run(ctx as ToolContext, async () => {
        const event = await getCachedEventById(eventId);
        if (!event) throw new PartnerError(404, "event_not_found", "Event not found");
        const detail = await buildEventDetail(event);
        const taken = new Set(detail.takenSeats);
        return {
          ...eventSummary(event, detail.takenSeats),
          freeSeatIds: event.seats.filter((seat) => !taken.has(seat)),
          takenSeatIds: event.seats.filter((seat) => taken.has(seat)),
        };
      })
  );

  server.registerTool(
    "reserve_seat",
    {
      title: "Reserve a seat",
      description: `Hold one seat for a customer. The hold expires at expiresAt unless paid. You cannot pay: give the customer the returned paymentUrl, where they pay by card. One seat per call (max ${MAX_SEATS_PER_RESERVATION} per customer through the website).`,
      inputSchema: z.object({
        eventId: z.string().min(1).max(64).describe("Screening id from search_events"),
        seatId: z.string().min(2).max(3).describe("Seat id from get_seats, e.g. D7"),
        customerName: z.string().min(2).max(100).describe("Customer's full name"),
        email: z.string().max(254).describe("Customer's e-mail; the ticket is sent there after payment"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      run(ctx as ToolContext, async (partnerId) => {
        const input = parsePartnerReservationInput(args);
        const created = await createPartnerReservation(partnerId, "mcp", input);
        const baseUrl = process.env.APP_BASE_URL ?? (ctx as ToolContext).http?.req?.url ?? getAppBaseUrl();
        return {
          ...created,
          paymentUrl: buildPaymentUrl(baseUrl, { ...created, eventId: input.eventId, seatId: input.seatId }),
        };
      })
  );

  server.registerTool(
    "get_reservation",
    {
      title: "Check a reservation",
      description:
        "Status of a reservation made with this API key: held (waiting for payment until expiresAt), paid (code = ticket code) or expired.",
      inputSchema: z.object({ reservationId: z.string().min(1).max(64).describe("reservationId from reserve_seat") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ reservationId }, ctx) =>
      run(ctx as ToolContext, (partnerId) => getPartnerReservation(partnerId, reservationId))
  );
}
