/**
 * Etap V integration tests: partner REST API and MCP server against a running server.
 *
 *   1. RESERVATION_TIMEOUT_MINUTES=0.05 npm run dev        (PARTNER_API_KEYS empty -> local dev keys)
 *   2. npx jest tests/integration/partner-api.test.ts --verbose
 *
 * TEST_BASE_URL overrides http://localhost:3000; PARTNER_A_KEY / PARTNER_B_KEY override the
 * local development keys (e.g. to run against a deployed preview).
 */
import { describe, expect, it } from "@jest/globals";

const BASE_URL = process.env.TEST_BASE_URL ?? "http://localhost:3000";
const KEY_A = process.env.PARTNER_A_KEY ?? "pk_local_partner_a_dev_only";
const KEY_B = process.env.PARTNER_B_KEY ?? "pk_local_partner_b_dev_only";
const EVENT_ID = "seans-2026-11-21-2030";

async function call(method: string, path: string, key: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE_URL}/api/partner/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body: json, headers: res.headers };
}

async function freeSeats(): Promise<string[]> {
  const { body } = await call("GET", `/events/${EVENT_ID}`, KEY_A);
  const event = body.event as { seats: string[] };
  const taken = new Set(body.takenSeats as string[]);
  return event.seats.filter((seat) => !taken.has(seat)).sort(() => Math.random() - 0.5);
}

function customer(seatId: string) {
  return { eventId: EVENT_ID, seatId, customerName: "Integracja Partner", email: `partner-${seatId}@example.com` };
}

describe("Partner API: klucz i format błędów", () => {
  it("brak klucza i zły klucz -> 401 { error: { code: unauthorized } }", async () => {
    for (const key of [null, "pk_definitely_not_a_key"]) {
      const res = await call("GET", "/events", key);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
    }
  });

  it("GET /events i /events/:id zwracają to samo co publiczne API, z nagłówkami limitu", async () => {
    const partner = await call("GET", "/events", KEY_A);
    const pub = await (await fetch(`${BASE_URL}/api/events`)).json();
    expect(partner.status).toBe(200);
    expect(partner.body).toEqual(pub);
    expect(partner.headers.get("x-ratelimit-limit")).toBe("60");

    const detail = await call("GET", `/events/${EVENT_ID}`, KEY_A);
    expect(Object.keys(detail.body).sort()).toEqual(["event", "soldOut", "takenSeats"]);
    expect((await call("GET", "/events/nie-ma-takiego", KEY_A)).body).toMatchObject({ error: { code: "event_not_found" } });
  });
});

describe("Partner API: rezerwacja -> confirm", () => {
  it("pełny przepływ z własnością rezerwacji", async () => {
    const [seat] = await freeSeats();
    const created = await call("POST", "/reservations", KEY_A, customer(seat));
    expect(created.status).toBe(201);
    expect(Object.keys(created.body).sort()).toEqual(["expiresAt", "reservationId"]);
    const id = created.body.reservationId as string;

    expect((await call("GET", `/reservations/${id}`, KEY_A)).body).toEqual({ status: "held", expiresAt: created.body.expiresAt });
    expect((await call("GET", `/reservations/${id}`, KEY_B)).status).toBe(404);
    expect((await call("POST", `/reservations/${id}/confirm`, KEY_B)).status).toBe(404);

    const confirmed = await call("POST", `/reservations/${id}/confirm`, KEY_A);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toEqual({ code: expect.stringMatching(/^TKT-/) });
    expect((await call("POST", `/reservations/${id}/confirm`, KEY_A)).body).toEqual(confirmed.body);
    expect((await call("GET", `/reservations/${id}`, KEY_A)).body).toMatchObject({ status: "paid", code: confirmed.body.code });

    const again = await call("POST", "/reservations", KEY_B, customer(seat));
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: "seat_taken" } });
  });

  it("[race] 6 równoległych rezerwacji tego samego miejsca od dwóch partnerów: dokładnie jedna 201", async () => {
    const [seat] = await freeSeats();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        call("POST", "/reservations", i % 2 ? KEY_A : KEY_B, { ...customer(seat), email: `race${i}@example.com` })
      )
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
  });

  it("Idempotency-Key: powtórka zwraca tę samą rezerwację, inne ciało -> 422", async () => {
    const [seat, other] = await freeSeats();
    const key = `it-${Date.now()}-${Math.random()}`;
    const first = await call("POST", "/reservations", KEY_A, customer(seat), { "Idempotency-Key": key });
    const replay = await call("POST", "/reservations", KEY_A, customer(seat), { "Idempotency-Key": key });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");

    const reused = await call("POST", "/reservations", KEY_A, customer(other), { "Idempotency-Key": key });
    expect(reused.status).toBe(422);
    expect(reused.body).toMatchObject({ error: { code: "idempotency_key_reused" } });
  });

  it("walidacja ciała -> 400 validation_error", async () => {
    const res = await call("POST", "/reservations", KEY_A, { eventId: EVENT_ID, seatIds: ["A1"], customerName: "Ab", email: "a@b.pl" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "validation_error" } });
  });
});

describe("Partner API: webhooki", () => {
  it("rejestracja zwraca webhookId i secret; cudzy DELETE -> 404; własny -> active:false", async () => {
    const created = await call("POST", "/webhooks", KEY_A, { url: "https://webhook.site/00000000-0000-4000-8000-000000000000" });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ webhookId: expect.stringMatching(/^wh_/), secret: expect.stringMatching(/^whsec_/) });
    const id = created.body.webhookId as string;

    expect((await call("DELETE", `/webhooks/${id}`, KEY_B)).body).toMatchObject({ error: { code: "webhook_not_found" } });
    expect((await call("DELETE", `/webhooks/${id}`, KEY_A)).body).toEqual({ webhookId: id, active: false });
  });
});

describe("MCP /api/mcp", () => {
  async function mcp(key: string | null, method: string, params?: unknown) {
    const res = await fetch(`${BASE_URL}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": "2025-06-18",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    return { status: res.status, message: line ? JSON.parse(line.slice(6)) : JSON.parse(text || "{}") };
  }

  it("bez klucza -> 401", async () => {
    expect((await mcp(null, "tools/list")).status).toBe(401);
  });

  it("udostępnia 4 narzędzia; reserve_seat zwraca paymentUrl; confirm przez API -> 409 payment_required", async () => {
    const tools = await mcp(KEY_A, "tools/list");
    expect(tools.message.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(
      ["get_reservation", "get_seats", "reserve_seat", "search_events"]
    );

    const [seat] = await freeSeats();
    const reserved = await mcp(KEY_A, "tools/call", { name: "reserve_seat", arguments: customer(seat) });
    const result = JSON.parse(reserved.message.result.content[0].text);
    expect(result).toEqual({
      reservationId: expect.any(String),
      expiresAt: expect.any(String),
      paymentUrl: expect.stringContaining(`reservationId=${result.reservationId}`),
    });

    const confirm = await call("POST", `/reservations/${result.reservationId}/confirm`, KEY_A);
    expect(confirm.status).toBe(409);
    expect(confirm.body).toMatchObject({ error: { code: "payment_required" } });

    const foreign = await mcp(KEY_B, "tools/call", { name: "get_reservation", arguments: { reservationId: result.reservationId } });
    expect(foreign.message.result.isError).toBe(true);
    expect(JSON.parse(foreign.message.result.content[0].text)).toMatchObject({ error: { code: "reservation_not_found" } });
  });
});

describe("Partner API: limit 60/min na klucz", () => {
  it("po 60 żądaniach w minucie kolejne dostają 429 rate_limited z Retry-After", async () => {
    const results = await Promise.all(Array.from({ length: 70 }, () => call("GET", "/events", KEY_B)));
    const limited = results.filter((r) => r.status === 429);
    expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(60);
    expect(limited.length).toBeGreaterThanOrEqual(10);
    expect(limited[0].body).toMatchObject({ error: { code: "rate_limited" } });
    expect(Number(limited[0].headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
