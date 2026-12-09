/**
 * Unit tests for Etap V (partners): API keys, Idempotency-Key, webhook URL checks and signing,
 * partner ownership in the shared reservation logic, and exactly-once partner events on the
 * purchase / expiry transitions. Runs against the in-memory fallback store.
 */
import { createHmac } from "crypto";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { findPartnerByKey } from "@/app/lib/partner-auth";
import { consumePartnerRateLimitInMemory, partnerRateLimitHeaders } from "@/app/lib/partner-rate-limit";
import {
  beginIdempotentRequest,
  completeIdempotentRequest,
  hashRequest,
} from "@/app/lib/idempotency";
import {
  checkWebhookUrlShape,
  disableWebhook,
  isPrivateAddress,
  registerWebhook,
  signPartnerPayload,
} from "@/app/lib/partner-webhooks";
import {
  confirmPartnerReservation,
  getPartnerReservation,
  reserveSeat,
} from "@/app/lib/partner-service";
import {
  createReservation,
  finalizeExpiredPartnerReservations,
  forceExpireReservationNow,
  purchaseReservation,
} from "@/app/lib/events-service";

const EVENT_ID = "seans-2026-12-04-1900";
const PARTNER_A = { id: "partner-a" };
const PARTNER_B = { id: "partner-b" };
const customer = (seatId: string) => ({ eventId: EVENT_ID, seatId, customerName: "Jan Kowalski", email: "jan@example.com" });

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

let fetchMock: jest.Mock<typeof fetch>;

beforeEach(() => {
  global._inMemoryStore = undefined;
  global._partnerWebhookStore = undefined;
  global._idempotencyStore = undefined;
  fetchMock = jest.fn<typeof fetch>(async () => new Response("ok", { status: 200 }));
  global.fetch = fetchMock;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("partner API keys", () => {
  it("resolves the built-in dev keys to partner-a and partner-b", () => {
    expect(findPartnerByKey("pk_test_partner_a_local")).toEqual({ id: "partner-a" });
    expect(findPartnerByKey("pk_test_partner_b_local")).toEqual({ id: "partner-b" });
  });

  it("rejects unknown keys", () => {
    expect(findPartnerByKey("pk_test_partner_c_local")).toBeNull();
    expect(findPartnerByKey("")).toBeNull();
  });

  it("uses PARTNER_API_KEYS when set", () => {
    const previous = process.env.PARTNER_API_KEYS;
    process.env.PARTNER_API_KEYS = "partner-a=secret-key-aaaaaaaaaaaa,partner-b=secret-key-bbbbbbbbbbbb";
    try {
      expect(findPartnerByKey("secret-key-bbbbbbbbbbbb")).toEqual({ id: "partner-b" });
      expect(findPartnerByKey("pk_test_partner_a_local")).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.PARTNER_API_KEYS;
      else process.env.PARTNER_API_KEYS = previous;
    }
  });
});

describe("Idempotency-Key", () => {
  it("replays the stored response for the same request", async () => {
    const hash = hashRequest({ a: 1, b: 2 });
    expect(await beginIdempotentRequest("partner-a:k", hash)).toEqual({ kind: "new" });
    await completeIdempotentRequest("partner-a:k", 201, { reservationId: "r1" });
    // Same body with keys in a different order is the same request.
    expect(await beginIdempotentRequest("partner-a:k", hashRequest({ b: 2, a: 1 }))).toEqual({
      kind: "replay",
      status: 201,
      body: { reservationId: "r1" },
    });
  });

  it("refuses the same key with a different request", async () => {
    await beginIdempotentRequest("partner-a:k", hashRequest({ seat: "A1" }));
    await completeIdempotentRequest("partner-a:k", 201, {});
    expect(await beginIdempotentRequest("partner-a:k", hashRequest({ seat: "A2" }))).toEqual({
      kind: "conflict",
      code: "idempotency_key_reused",
    });
  });

  it("reports a request still in flight", async () => {
    const hash = hashRequest({});
    await beginIdempotentRequest("partner-a:k", hash);
    expect(await beginIdempotentRequest("partner-a:k", hash)).toEqual({ kind: "conflict", code: "idempotency_key_in_use" });
  });

  it("does not store 5xx results, so the partner can retry", async () => {
    const hash = hashRequest({});
    await beginIdempotentRequest("partner-a:k", hash);
    await completeIdempotentRequest("partner-a:k", 500, null);
    expect(await beginIdempotentRequest("partner-a:k", hash)).toEqual({ kind: "new" });
  });

  it("scopes keys per partner", async () => {
    const hash = hashRequest({});
    await beginIdempotentRequest("partner-a:k", hash);
    expect(await beginIdempotentRequest("partner-b:k", hash)).toEqual({ kind: "new" });
  });
});

describe("webhook URL and signature", () => {
  it("signs <timestamp>.<body> with HMAC-SHA256 hex", () => {
    const expected = createHmac("sha256", "whsec_x").update("1700000000.{\"a\":1}").digest("hex");
    expect(signPartnerPayload("whsec_x", "1700000000", "{\"a\":1}")).toBe(expected);
  });

  it("accepts https URLs and rejects other schemes and credentials", () => {
    expect(checkWebhookUrlShape("https://webhook.site/abc")).toBeNull();
    expect(checkWebhookUrlShape("ftp://example.com")).not.toBeNull();
    expect(checkWebhookUrlShape("https://user:pass@example.com")).not.toBeNull();
    expect(checkWebhookUrlShape("not a url")).not.toBeNull();
    expect(checkWebhookUrlShape(42)).not.toBeNull();
  });

  it("recognizes private and loopback addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  it("catches IPv4 hidden in IPv6 the way the URL parser spells it", () => {
    // new URL("https://[::ffff:169.254.169.254]/").hostname === "[::ffff:a9fe:a9fe]"
    for (const ip of ["::ffff:a9fe:a9fe", "::ffff:7f00:1", "::7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const raw of ["https://[::ffff:127.0.0.1]/hook", "https://[::ffff:169.254.169.254]/latest"]) {
      const previous = process.env.NODE_ENV;
      Object.assign(process.env, { NODE_ENV: "production" });
      try {
        expect(checkWebhookUrlShape(raw)).toBe("url must point to a public host");
      } finally {
        Object.assign(process.env, { NODE_ENV: previous });
      }
    }
  });
});

describe("partner rate limit (60 per minute, sliding window)", () => {
  it("allows exactly 60 requests in any 60 s and frees slots as old requests leave the window", () => {
    const id = `rl-${Date.now()}`;
    const t0 = 1_000_000;
    for (let i = 0; i < 60; i++) {
      expect(consumePartnerRateLimitInMemory(id, t0 + i * 100).allowed).toBe(true);
    }
    const denied = consumePartnerRateLimitInMemory(id, t0 + 6_500);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(partnerRateLimitHeaders(denied, t0 + 6_500)["Retry-After"]).toBe("54");

    // No burst across a window boundary: still denied just before the first hit is 60 s old.
    expect(consumePartnerRateLimitInMemory(id, t0 + 59_999).allowed).toBe(false);
    expect(consumePartnerRateLimitInMemory(id, t0 + 60_001).allowed).toBe(true);
  });

  it("keeps separate budgets per partner", () => {
    const a = `rl-a-${Date.now()}`;
    for (let i = 0; i < 60; i++) consumePartnerRateLimitInMemory(a, 0);
    expect(consumePartnerRateLimitInMemory(a, 1).allowed).toBe(false);
    expect(consumePartnerRateLimitInMemory(`rl-b-${Date.now()}`, 1).allowed).toBe(true);
  });
});

describe("partner reservations", () => {
  it("lets only the owning partner read and confirm a reservation", async () => {
    const { reservationId } = await reserveSeat(PARTNER_A, customer("A1"), "api");

    expect(await getPartnerReservation(PARTNER_A, reservationId)).toMatchObject({ status: "held" });
    await expect(getPartnerReservation(PARTNER_B, reservationId)).rejects.toThrow("RESERVATION_NOT_FOUND");
    await expect(confirmPartnerReservation(PARTNER_B, reservationId)).rejects.toThrow("RESERVATION_NOT_FOUND");
  });

  it("does not expose public reservations to partners", async () => {
    const { reservationId } = await createReservation({
      eventId: EVENT_ID,
      seatIds: ["A2"],
      customerName: "Web Customer",
      email: "web@example.com",
    });
    await expect(getPartnerReservation(PARTNER_A, reservationId)).rejects.toThrow("RESERVATION_NOT_FOUND");
  });

  it("confirms idempotently and returns the ticket code", async () => {
    const { reservationId } = await reserveSeat(PARTNER_A, customer("A3"), "api");
    const first = await confirmPartnerReservation(PARTNER_A, reservationId);
    const second = await confirmPartnerReservation(PARTNER_A, reservationId);
    expect(first.code).toMatch(/^TKT-A3-/);
    expect(second.code).toBe(first.code);
    expect(await getPartnerReservation(PARTNER_A, reservationId)).toMatchObject({ status: "paid", code: first.code });
  });

  it("refuses to confirm an expired reservation", async () => {
    const { reservationId } = await reserveSeat(PARTNER_A, customer("A4"), "api");
    await forceExpireReservationNow(reservationId);
    await expect(confirmPartnerReservation(PARTNER_A, reservationId)).rejects.toThrow("RESERVATION_EXPIRED");
  });

  it("refuses to confirm an MCP reservation without payment", async () => {
    const { reservationId } = await reserveSeat(PARTNER_A, customer("A5"), "mcp");
    await expect(confirmPartnerReservation(PARTNER_A, reservationId)).rejects.toThrow("PAYMENT_REQUIRED");
  });

  it("never hands one partner's reservation to another for the same seat and e-mail", async () => {
    const first = await reserveSeat(PARTNER_A, customer("A6"), "api");
    // Same partner, same request: the existing reservation is returned (Etap I idempotency).
    expect((await reserveSeat(PARTNER_A, customer("A6"), "api")).reservationId).toBe(first.reservationId);
    // Another partner asking for the same seat for the same e-mail gets a conflict, not A's id.
    await expect(reserveSeat(PARTNER_B, customer("A6"), "api")).rejects.toThrow("SEAT_ALREADY_TAKEN");
  });
});

describe("partner events", () => {
  async function bodiesSent(): Promise<Array<{ type: string; data: Record<string, unknown> }>> {
    await flush();
    return fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  }

  it("sends one signed ticket.purchased on confirm", async () => {
    const { secret } = await registerWebhook("partner-a", "https://partner-a.example.com/hook");
    const { reservationId } = await reserveSeat(PARTNER_A, customer("B1"), "api");
    const { code } = await confirmPartnerReservation(PARTNER_A, reservationId);
    await confirmPartnerReservation(PARTNER_A, reservationId);

    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://partner-a.example.com/hook");
    const headers = (init as RequestInit).headers as Record<string, string>;
    const body = String((init as RequestInit).body);
    expect(headers["X-Signature"]).toBe(signPartnerPayload(secret, headers["X-Timestamp"], body));

    const event = JSON.parse(body);
    expect(Object.keys(event).sort()).toEqual(["createdAt", "data", "id", "type"]);
    expect(event).toMatchObject({ type: "ticket.purchased", data: { reservationId, code, seatId: "B1", status: "paid" } });
  });

  it("sends ticket.purchased when an MCP reservation is paid (Stripe path)", async () => {
    await registerWebhook("partner-a", "https://partner-a.example.com/hook");
    const { reservationId } = await reserveSeat(PARTNER_A, customer("B2"), "mcp");
    await purchaseReservation(reservationId); // what the Stripe webhook calls
    expect(await bodiesSent()).toEqual([expect.objectContaining({ type: "ticket.purchased" })]);
  });

  it("sends one reservation.expired from the expiry sweep", async () => {
    await registerWebhook("partner-a", "https://partner-a.example.com/hook");
    const { reservationId } = await reserveSeat(PARTNER_A, customer("B3"), "api");
    await forceExpireReservationNow(reservationId);

    expect(await finalizeExpiredPartnerReservations()).toBe(1);
    expect(await finalizeExpiredPartnerReservations()).toBe(0);
    await getPartnerReservation(PARTNER_A, reservationId); // a later read must not re-emit

    expect(await bodiesSent()).toEqual([
      expect.objectContaining({ type: "reservation.expired", data: expect.objectContaining({ reservationId, status: "expired" }) }),
    ]);
  });

  it("only notifies the partner that owns the reservation", async () => {
    await registerWebhook("partner-b", "https://partner-b.example.com/hook");
    const { reservationId } = await reserveSeat(PARTNER_A, customer("B4"), "api");
    await confirmPartnerReservation(PARTNER_A, reservationId);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops sending after the webhook is deleted, and hides it from other partners", async () => {
    const { webhookId } = await registerWebhook("partner-a", "https://partner-a.example.com/hook");
    await expect(disableWebhook("partner-b", webhookId)).rejects.toThrow("WEBHOOK_NOT_FOUND");
    await disableWebhook("partner-a", webhookId);

    const { reservationId } = await reserveSeat(PARTNER_A, customer("B5"), "api");
    await confirmPartnerReservation(PARTNER_A, reservationId);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a failing partner endpoint never fails the sale", async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error("ECONNREFUSED");
    });
    await registerWebhook("partner-a", "https://partner-a.example.com/hook");
    const { reservationId } = await reserveSeat(PARTNER_A, customer("B6"), "api");
    await expect(confirmPartnerReservation(PARTNER_A, reservationId)).resolves.toMatchObject({ code: expect.any(String) });
    await flush();
    const delivery = global._partnerWebhookStore!.deliveries[0];
    expect(delivery).toMatchObject({ status: "pending", attempts: 1, lastError: "ECONNREFUSED" });
  });
});
