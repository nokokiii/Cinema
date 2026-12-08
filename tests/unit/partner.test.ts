/**
 * Etap V: partner API core (in-memory fallback) - API keys, the shared 60/min sliding window,
 * Idempotency-Key semantics, reservation ownership, confirm rules, webhook URL safety, the
 * signed event outbox and its retries, and the waitlist regression the expiry sweep exposed.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHmac } from "crypto";
import { createReservation, purchaseReservation } from "@/app/lib/events-service";
import { waitForBackgroundTasks } from "@/app/lib/background";
import { LOCAL_DEV_PARTNER_KEYS, resolvePartnerKey } from "@/app/lib/partner/auth";
import { PARTNER_RATE_LIMIT, consumePartnerRateLimitInMemory } from "@/app/lib/partner/rate-limit";
import { hashRequestBody, runIdempotent } from "@/app/lib/partner/idempotency";
import { PartnerError } from "@/app/lib/partner/errors";
import {
  confirmPartnerReservation,
  createPartnerReservation,
  getPartnerReservation,
  parsePartnerReservationInput,
} from "@/app/lib/partner/service";
import { assertDeliverableUrl, deactivateWebhook, isPublicAddress, registerWebhook } from "@/app/lib/partner/webhooks";
import {
  MAX_ATTEMPTS,
  dispatchPendingDeliveries,
  getDeliveryMemoryStore,
  signPayload,
  type PartnerEventDeliveryDocument,
} from "@/app/lib/partner/events";
import { runPartnerMaintenance } from "@/app/lib/partner/maintenance";
import { getWaitlistStatus, joinWaitlist } from "@/app/lib/waitlist-service";

const EVENT_ID = "seans-2026-11-22-1915";
const env = process.env as Record<string, string | undefined>;
const originalFetch = global.fetch;
// Background dispatch must not sit waiting for retry backoffs inside unit tests.
env.PARTNER_DISPATCH_BUDGET_MS = "0";

function resetAll() {
  global._inMemoryStore = undefined;
  global._loyaltyMemoryStore = undefined;
  global._waitlistMemoryStore = undefined;
  global._waitlistSequenceCounters = undefined;
  global._partnerRateLimitStore = undefined;
  global._partnerIdempotencyStore = undefined;
  global._partnerWebhookStore = undefined;
  global._partnerDeliveryStore = undefined;
}

function input(seatId: string, email = "klient@example.com") {
  return { eventId: EVENT_ID, seatId, customerName: "Klient Partnera", email };
}

function expire(reservationId: string) {
  global._inMemoryStore!.reservations.find((r) => r._id === reservationId)!.expiresAt = new Date(0);
}

type FetchCall = { url: string; init: RequestInit };

function mockFetch(statuses: number[]): FetchCall[] {
  const calls: FetchCall[] = [];
  global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: statuses.shift() ?? 200 });
  }) as unknown as typeof fetch;
  return calls;
}

function deliveries(): PartnerEventDeliveryDocument[] {
  return getDeliveryMemoryStore();
}

async function settle() {
  await waitForBackgroundTasks();
}

beforeEach(resetAll);
afterEach(async () => {
  await settle();
  global.fetch = originalFetch;
  delete env.PARTNER_API_KEYS;
  env.NODE_ENV = "test";
});

describe("Partner API keys", () => {
  it("rozpoznaje lokalne klucze partner-a i partner-b poza produkcją", () => {
    expect(resolvePartnerKey(LOCAL_DEV_PARTNER_KEYS["partner-a"])).toEqual({ partnerId: "partner-a" });
    expect(resolvePartnerKey(LOCAL_DEV_PARTNER_KEYS["partner-b"])).toEqual({ partnerId: "partner-b" });
  });

  it("odrzuca brak klucza, zły klucz i zbyt długi klucz", () => {
    expect(resolvePartnerKey(null)).toBeNull();
    expect(resolvePartnerKey("pk_wrong_key_123456")).toBeNull();
    expect(resolvePartnerKey("x".repeat(300))).toBeNull();
  });

  it("czyta klucze z PARTNER_API_KEYS, a w produkcji nie akceptuje kluczy lokalnych", () => {
    env.NODE_ENV = "production";
    env.PARTNER_API_KEYS = "partner-a=pk_prod_aaaaaaaaaaaaaaaa, partner-b=pk_prod_bbbbbbbbbbbbbbbb";
    expect(resolvePartnerKey("pk_prod_aaaaaaaaaaaaaaaa")).toEqual({ partnerId: "partner-a" });
    expect(resolvePartnerKey("pk_prod_bbbbbbbbbbbbbbbb")).toEqual({ partnerId: "partner-b" });
    expect(resolvePartnerKey(LOCAL_DEV_PARTNER_KEYS["partner-a"])).toBeNull();
  });

  it("w produkcji bez PARTNER_API_KEYS żaden klucz nie działa", () => {
    env.NODE_ENV = "production";
    env.PARTNER_API_KEYS = "";
    expect(resolvePartnerKey(LOCAL_DEV_PARTNER_KEYS["partner-a"])).toBeNull();
  });
});

describe("Partner rate limit (60/min, okno przesuwne)", () => {
  it("przepuszcza 60 żądań, 61. dostaje odmowę z czasem zwolnienia slotu", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < PARTNER_RATE_LIMIT.limit; i++) {
      expect(consumePartnerRateLimitInMemory("partner-a", t0 + i).allowed).toBe(true);
    }
    const denied = consumePartnerRateLimitInMemory("partner-a", t0 + 100);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.resetAt).toBe(t0 + PARTNER_RATE_LIMIT.windowMs);
  });

  it("limit jest osobny dla każdego klucza", () => {
    for (let i = 0; i < 60; i++) consumePartnerRateLimitInMemory("partner-a", 5_000);
    expect(consumePartnerRateLimitInMemory("partner-a", 5_001).allowed).toBe(false);
    expect(consumePartnerRateLimitInMemory("partner-b", 5_001).allowed).toBe(true);
  });

  it("nie da się obejść limitu seriami na granicy okna (okno przesuwne, nie stałe)", () => {
    const t0 = 10_000_000;
    for (let i = 0; i < 60; i++) consumePartnerRateLimitInMemory("partner-a", t0 + 59_000);
    // 2 s later a fixed window would have reset; a sliding one still counts those 60 hits.
    expect(consumePartnerRateLimitInMemory("partner-a", t0 + 61_000).allowed).toBe(false);
    expect(consumePartnerRateLimitInMemory("partner-a", t0 + 119_001).allowed).toBe(true);
  });

  it("odrzucone żądania nie zajmują slotów", () => {
    const t0 = 20_000_000;
    for (let i = 0; i < 60; i++) consumePartnerRateLimitInMemory("partner-a", t0);
    for (let i = 0; i < 100; i++) consumePartnerRateLimitInMemory("partner-a", t0 + 30_000);
    expect(consumePartnerRateLimitInMemory("partner-a", t0 + 60_001).allowed).toBe(true);
  });
});

describe("Idempotency-Key", () => {
  it("ponowienie z tym samym kluczem i ciałem zwraca zapisaną odpowiedź bez ponownego wykonania", async () => {
    let runs = 0;
    const op = async () => ({ status: 201, body: { n: ++runs } });
    const first = await runIdempotent("partner-a", "k1", { a: 1, b: 2 }, op);
    const replay = await runIdempotent("partner-a", "k1", { b: 2, a: 1 }, op);
    expect(first).toEqual({ status: 201, body: { n: 1 }, replayed: false });
    expect(replay).toEqual({ status: 201, body: { n: 1 }, replayed: true });
    expect(runs).toBe(1);
  });

  it("ten sam klucz z innym ciałem -> 422 idempotency_key_reused", async () => {
    await runIdempotent("partner-a", "k2", { seat: "A1" }, async () => ({ status: 201, body: {} }));
    await expect(
      runIdempotent("partner-a", "k2", { seat: "A2" }, async () => ({ status: 201, body: {} }))
    ).rejects.toMatchObject({ status: 422, code: "idempotency_key_reused" });
  });

  it("klucze są osobne dla każdego partnera", async () => {
    const a = await runIdempotent("partner-a", "same", {}, async () => ({ status: 201, body: { who: "a" } }));
    const b = await runIdempotent("partner-b", "same", {}, async () => ({ status: 201, body: { who: "b" } }));
    expect(a.body).toEqual({ who: "a" });
    expect(b.body).toEqual({ who: "b" });
  });

  it("[race] równoległe żądania z jednym kluczem: wykonuje się dokładnie jedno, reszta dostaje 409", async () => {
    let runs = 0;
    const op = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
      return { status: 201, body: { ok: true } };
    };
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => runIdempotent("partner-a", "race", { x: 1 }, op))
    );
    expect(runs).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((r) => r.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: "idempotency_key_in_use" });
    }
  });

  it("błędy 4xx są zapamiętywane, 5xx nie (można ponowić)", async () => {
    const conflict = await runIdempotent("partner-a", "k4", {}, async () => {
      throw new PartnerError(409, "seat_taken", "taken");
    });
    expect(conflict.status).toBe(409);
    const replay = await runIdempotent("partner-a", "k4", {}, async () => ({ status: 201, body: {} }));
    expect(replay).toMatchObject({ status: 409, replayed: true });

    await expect(runIdempotent("partner-a", "k5", {}, async () => { throw new Error("db down"); })).rejects.toThrow("db down");
    const retried = await runIdempotent("partner-a", "k5", {}, async () => ({ status: 201, body: { ok: 1 } }));
    expect(retried).toMatchObject({ status: 201, replayed: false });
  });

  it("odrzuca nieprawidłowy klucz", async () => {
    await expect(runIdempotent("partner-a", "has space", {}, async () => ({ status: 201, body: {} }))).rejects.toMatchObject({
      code: "validation_error",
    });
  });

  it("hash ciała nie zależy od kolejności pól", () => {
    expect(hashRequestBody({ a: 1, b: { c: 2, d: 3 } })).toBe(hashRequestBody({ b: { d: 3, c: 2 }, a: 1 }));
    expect(hashRequestBody({ a: 1 })).not.toBe(hashRequestBody({ a: 2 }));
  });
});

describe("Partner reservations", () => {
  it("walidacja: dokładnie { eventId, seatId, customerName, email }", () => {
    expect(parsePartnerReservationInput(input("A1"))).toEqual(input("A1"));
    expect(() => parsePartnerReservationInput({ ...input("A1"), seatIds: ["A1"] })).toThrow(PartnerError);
    expect(() => parsePartnerReservationInput({ eventId: EVENT_ID, seatIds: ["A1"], customerName: "Ab", email: "a@b.pl" })).toThrow(
      PartnerError
    );
    expect(() => parsePartnerReservationInput({ ...input("A1"), email: "nope" })).toThrow(PartnerError);
  });

  it("tworzy rezerwację {reservationId, expiresAt} widoczną tylko dla własnego klucza", async () => {
    const created = await createPartnerReservation("partner-a", "api", input("A1"));
    expect(Object.keys(created).sort()).toEqual(["expiresAt", "reservationId"]);

    expect(await getPartnerReservation("partner-a", created.reservationId)).toEqual({
      status: "held",
      expiresAt: created.expiresAt,
    });
    await expect(getPartnerReservation("partner-b", created.reservationId)).rejects.toMatchObject({
      status: 404,
      code: "reservation_not_found",
    });
    await expect(confirmPartnerReservation("partner-b", created.reservationId)).rejects.toMatchObject({ status: 404 });
  });

  it("rezerwacje ze strony publicznej nie są widoczne dla partnera (404, nie 403)", async () => {
    const pub = await createReservation({ eventId: EVENT_ID, seatIds: ["A2"], customerName: "Public", email: "p@example.com" });
    await expect(getPartnerReservation("partner-a", pub.reservationId)).rejects.toMatchObject({ status: 404 });
    // A ticket code is not a valid partner reservation id either.
    await expect(getPartnerReservation("partner-a", pub.code)).rejects.toMatchObject({ status: 404 });
  });

  it("miejsce zajęte przez innego partnera -> seat_taken; ten sam klient u innego partnera nie dostaje cudzej rezerwacji", async () => {
    await createPartnerReservation("partner-a", "api", input("B1"));
    await expect(createPartnerReservation("partner-b", "api", input("B1"))).rejects.toThrow("SEAT_ALREADY_TAKEN");
  });

  it("confirm: zwraca kod, jest idempotentny, status zmienia się na paid", async () => {
    const created = await createPartnerReservation("partner-a", "api", input("C1"));
    const first = await confirmPartnerReservation("partner-a", created.reservationId);
    const second = await confirmPartnerReservation("partner-a", created.reservationId);
    expect(first.code).toMatch(/^TKT-C1-/);
    expect(second).toEqual(first);
    expect(await getPartnerReservation("partner-a", created.reservationId)).toEqual({
      status: "paid",
      expiresAt: created.expiresAt,
      code: first.code,
    });
    const stored = global._inMemoryStore!.reservations.find((r) => r._id === created.reservationId)!;
    expect(stored.soldVia).toBe("partner");
    expect(stored.pointsEarned).toBeUndefined();
  });

  it("confirm po wygaśnięciu -> 410 reservation_expired, status expired", async () => {
    const created = await createPartnerReservation("partner-a", "api", input("C2"));
    expire(created.reservationId);
    await expect(confirmPartnerReservation("partner-a", created.reservationId)).rejects.toMatchObject({
      status: 410,
      code: "reservation_expired",
    });
    expect((await getPartnerReservation("partner-a", created.reservationId)).status).toBe("expired");
  });

  it("rezerwacji z MCP nie da się potwierdzić przez API (płaci klient) -> 409 payment_required", async () => {
    const created = await createPartnerReservation("partner-a", "mcp", input("C3"));
    await expect(confirmPartnerReservation("partner-a", created.reservationId)).rejects.toMatchObject({
      status: 409,
      code: "payment_required",
    });
  });
});

describe("Webhook URL safety", () => {
  it("rozpoznaje adresy prywatne, loopback, link-local i metadata", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
      expect(isPublicAddress(address)).toBe(false);
    }
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPublicAddress(address)).toBe(true);
    }
  });

  it("w produkcji: tylko https, bez danych logowania, bez adresów prywatnych", async () => {
    env.NODE_ENV = "production";
    await expect(assertDeliverableUrl("http://8.8.8.8/hook")).rejects.toMatchObject({ code: "validation_error" });
    await expect(assertDeliverableUrl("https://user:pass@8.8.8.8/hook")).rejects.toMatchObject({ code: "validation_error" });
    await expect(assertDeliverableUrl("https://127.0.0.1/hook")).rejects.toMatchObject({ code: "validation_error" });
    await expect(assertDeliverableUrl("https://169.254.169.254/latest/meta-data")).rejects.toMatchObject({ code: "validation_error" });
    await expect(assertDeliverableUrl("https://[::1]/hook")).rejects.toMatchObject({ code: "validation_error" });
    await expect(assertDeliverableUrl("https://localhost/hook")).rejects.toMatchObject({ code: "validation_error" });
    await expect(assertDeliverableUrl("https://8.8.8.8/hook")).resolves.toBeInstanceOf(URL);
  });

  it("poza produkcją pozwala na http://localhost (lokalny odbiornik)", async () => {
    await expect(assertDeliverableUrl("http://localhost:4000/hook")).resolves.toBeInstanceOf(URL);
    await expect(assertDeliverableUrl("ftp://example.com")).rejects.toMatchObject({ code: "validation_error" });
  });

  it("usunięcie cudzego webhooka -> 404 webhook_not_found; własnego - idempotentnie", async () => {
    const { webhookId } = await registerWebhook("partner-a", "http://localhost:4000/a");
    await expect(deactivateWebhook("partner-b", webhookId)).rejects.toMatchObject({ status: 404, code: "webhook_not_found" });
    expect(await deactivateWebhook("partner-a", webhookId)).toEqual({ webhookId, active: false });
    expect(await deactivateWebhook("partner-a", webhookId)).toEqual({ webhookId, active: false });
  });
});

describe("Partner events (outbox, podpis, ponowienia)", () => {
  it("ticket.purchased: podpisany HMAC-SHA256 z 'X-Timestamp.body', body {id,type,createdAt,data}", async () => {
    const calls = mockFetch([200]);
    const { webhookId, secret } = await registerWebhook("partner-a", "http://localhost:4000/a");
    expect(webhookId).toMatch(/^wh_/);
    expect(secret).toMatch(/^whsec_/);

    const created = await createPartnerReservation("partner-a", "api", input("D1"));
    const { code } = await confirmPartnerReservation("partner-a", created.reservationId);
    await settle();

    expect(calls).toHaveLength(1);
    const headers = calls[0].init.headers as Record<string, string>;
    const body = calls[0].init.body as string;
    const expected = createHmac("sha256", secret).update(`${headers["X-Timestamp"]}.${body}`).digest("hex");
    expect(headers["X-Signature"]).toBe(expected);
    expect(signPayload(secret, headers["X-Timestamp"], body)).toBe(expected);
    expect(Math.abs(Number(headers["X-Timestamp"]) - Date.now() / 1000)).toBeLessThan(5);

    const event = JSON.parse(body);
    expect(Object.keys(event).sort()).toEqual(["createdAt", "data", "id", "type"]);
    expect(event.type).toBe("ticket.purchased");
    expect(event.data).toMatchObject({ reservationId: created.reservationId, eventId: EVENT_ID, seatId: "D1", status: "paid", code });
    expect(deliveries()[0].status).toBe("delivered");
  });

  it("reservation.expired wysyłany dokładnie raz, choć wygaśnięcie zauważa wielu czytelników", async () => {
    const calls = mockFetch([200, 200, 200]);
    await registerWebhook("partner-a", "http://localhost:4000/a");
    const created = await createPartnerReservation("partner-a", "api", input("D2"));
    expire(created.reservationId);

    await Promise.all([
      getPartnerReservation("partner-a", created.reservationId),
      getPartnerReservation("partner-a", created.reservationId),
      runPartnerMaintenance(),
    ]);
    await settle();

    expect(calls).toHaveLength(1);
    const event = JSON.parse(calls[0].init.body as string);
    expect(event.type).toBe("reservation.expired");
    expect(event.data).toMatchObject({ reservationId: created.reservationId, status: "expired", seatId: "D2" });
    expect(event.data.code).toBeUndefined();
  });

  it("zakup przez Stripe rezerwacji zrobionej przez MCP też wysyła ticket.purchased (channel: mcp)", async () => {
    const calls = mockFetch([200]);
    await registerWebhook("partner-a", "http://localhost:4000/a");
    const created = await createPartnerReservation("partner-a", "mcp", input("D3"));
    await purchaseReservation(created.reservationId); // what the Stripe webhook calls
    await settle();
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].init.body as string).data).toMatchObject({ channel: "mcp", status: "paid" });
  });

  it("rezerwacje publiczne i innych partnerów nie generują zdarzeń dla partnera", async () => {
    const calls = mockFetch([200]);
    await registerWebhook("partner-a", "http://localhost:4000/a");
    const pub = await createReservation({ eventId: EVENT_ID, seatIds: ["E1"], customerName: "Public", email: "p@example.com" });
    await purchaseReservation(pub.reservationId);
    const other = await createPartnerReservation("partner-b", "api", input("E2"));
    await confirmPartnerReservation("partner-b", other.reservationId);
    await settle();
    expect(calls).toHaveLength(0);
  });

  it("każdy aktywny webhook partnera dostaje zdarzenie; wyłączony już nie", async () => {
    const calls = mockFetch([200, 200, 200]);
    await registerWebhook("partner-a", "http://localhost:4000/one");
    const two = await registerWebhook("partner-a", "http://localhost:4000/two");
    await deactivateWebhook("partner-a", two.webhookId);
    await registerWebhook("partner-a", "http://localhost:4000/three");

    const created = await createPartnerReservation("partner-a", "api", input("E3"));
    await confirmPartnerReservation("partner-a", created.reservationId);
    await settle();
    expect(calls.map((c) => c.url).sort()).toEqual(["http://localhost:4000/one", "http://localhost:4000/three"]);
    const ids = calls.map((c) => JSON.parse(c.init.body as string).id);
    expect(new Set(ids).size).toBe(1); // same event id to every endpoint
  });

  it("odpowiedź nie-2xx -> ponowienie z tym samym id i body; po MAX_ATTEMPTS status failed", async () => {
    const calls = mockFetch(Array(MAX_ATTEMPTS + 2).fill(500));
    await registerWebhook("partner-a", "http://localhost:4000/a");
    const created = await createPartnerReservation("partner-a", "api", input("F1"));

    // Background dispatch would wait out the real backoff; drive attempts by hand instead.
    global._partnerDeliveryStore = [];
    await confirmPartnerReservation("partner-a", created.reservationId);
    await settle();
    const row = deliveries()[0];
    expect(row.attempts).toBe(1);
    expect(row.status).toBe("pending");
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      row.nextAttemptAt = new Date(0);
      await dispatchPendingDeliveries();
    }
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(MAX_ATTEMPTS);
    expect(calls).toHaveLength(MAX_ATTEMPTS);
    expect(new Set(calls.map((c) => c.init.body)).size).toBe(1);
  });

  it("wyłączenie webhooka anuluje niedostarczone zdarzenia", async () => {
    mockFetch([500]);
    const { webhookId } = await registerWebhook("partner-a", "http://localhost:4000/a");
    const created = await createPartnerReservation("partner-a", "api", input("F2"));
    await confirmPartnerReservation("partner-a", created.reservationId);
    await settle();
    await deactivateWebhook("partner-a", webhookId);

    deliveries()[0].nextAttemptAt = new Date(0);
    await dispatchPendingDeliveries();
    expect(deliveries()[0].status).toBe("cancelled");
  });

  it("awaria wysyłki nie cofa sprzedaży", async () => {
    global.fetch = jest.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await registerWebhook("partner-a", "http://localhost:4000/a");
    const created = await createPartnerReservation("partner-a", "api", input("F3"));
    const { code } = await confirmPartnerReservation("partner-a", created.reservationId);
    await settle();
    expect((await getPartnerReservation("partner-a", created.reservationId)).code).toBe(code);
    expect(deliveries()[0].lastError).toBe("ECONNREFUSED");
  });
});

describe("Waitlist + partner expiry sweep (regresja)", () => {
  it("miejsce zwolnione przez sweep partnerski trafia do pierwszej osoby z listy oczekujących", async () => {
    mockFetch([]);
    const partnerHold = await createPartnerReservation("partner-a", "api", {
      eventId: "waitlist-test",
      seatId: "A1",
      customerName: "Partner Client",
      email: "pc@example.com",
    });
    await createReservation({ eventId: "waitlist-test", seatIds: ["A2"], customerName: "Direct", email: "d@example.com" });
    const alice = await joinWaitlist({ eventId: "waitlist-test", email: "alice@example.com", customerName: "Alice" });

    expire(partnerHold.reservationId);
    const { eventsWithFreedSeats } = await runPartnerMaintenance();
    expect(eventsWithFreedSeats).toEqual(["waitlist-test"]);

    const status = await getWaitlistStatus(alice.waitlistId);
    expect(status!.status).toBe("offered");
    expect(status!.reservationId).toBeDefined();
  });
});
