// Etap V: events sent to partners (ticket.purchased, reservation.expired).
//
// Emission is called from exactly two places in the booking core - the single atomic
// RESERVED -> PURCHASED transition and the single atomic RESERVED -> EXPIRED finalization -
// so an event is produced once per real state change no matter which path caused it
// (partner confirm, Stripe webhook for an MCP-made reservation, expiry noticed by any reader).
//
// Delivery uses an outbox: one row per (event, active webhook) with a deterministic _id, so
// re-emitting is a no-op. Rows are sent after the HTTP response (never blocking or failing
// the sale), claimed atomically so two workers can't send the same row at once, retried with
// backoff on non-2xx / network errors, and given up on after MAX_ATTEMPTS. Delivery is
// therefore at-least-once: partners must dedupe by event `id` (documented on /docs).
//
// This module must not import events-service (events-service imports it).
import { createHash, createHmac } from "crypto";
import type { Db } from "mongodb";
import { getDb } from "../mongodb";
import { runInBackground, sleep } from "../background";
import type { ReservationDocument } from "../types";
import { assertDeliverableUrl, getActiveWebhooks, getWebhook } from "./webhooks";

export type PartnerEventType = "ticket.purchased" | "reservation.expired";

export interface PartnerEventPayload {
  id: string;
  type: PartnerEventType;
  createdAt: string;
  data: {
    reservationId: string;
    eventId: string;
    seatId: string;
    status: "paid" | "expired";
    expiresAt: string;
    channel: "api" | "mcp";
    code?: string;
  };
}

export type DeliveryStatus = "pending" | "delivered" | "failed" | "cancelled";

export interface PartnerEventDeliveryDocument {
  _id: string;
  partnerId: string;
  webhookId: string;
  eventId: string;
  eventType: PartnerEventType;
  // Serialized once at emission: every retry sends (and signs) byte-identical JSON.
  body: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil?: Date;
  lastStatus?: number;
  lastError?: string;
  createdAt: Date;
  deliveredAt?: Date;
}

export const MAX_ATTEMPTS = 6;
// Wait before attempt n+1 after attempt n failed (n = 1..5).
const BACKOFF_MS = [10_000, 30_000, 120_000, 600_000, 3_600_000];
const DELIVERY_TIMEOUT_MS = 5_000;
const CLAIM_MS = 30_000;

declare global {
  var _partnerDeliveryStore: PartnerEventDeliveryDocument[] | undefined;
  var _partnerDeliveryIndexes: Promise<void> | undefined;
}

export function getDeliveryMemoryStore(): PartnerEventDeliveryDocument[] {
  if (!global._partnerDeliveryStore) global._partnerDeliveryStore = [];
  return global._partnerDeliveryStore;
}

// How long a background dispatch stays alive to make quick retries (10 s, 30 s) itself.
function dispatchBudgetMs(): number {
  const configured = Number(process.env.PARTNER_DISPATCH_BUDGET_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 45_000;
}

/** `X-Signature` = hex HMAC-SHA256 over `${timestamp}.${body}`, keyed with the webhook secret. */
export function signPayload(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function eventIdFor(type: PartnerEventType, reservationId: string): string {
  return `evt_${createHash("sha256").update(`${type}:${reservationId}`).digest("hex").slice(0, 32)}`;
}

export function buildEventPayload(
  type: PartnerEventType,
  reservation: ReservationDocument,
  now: Date = new Date()
): PartnerEventPayload {
  return {
    id: eventIdFor(type, reservation._id),
    type,
    createdAt: now.toISOString(),
    data: {
      reservationId: reservation._id,
      eventId: reservation.eventId,
      seatId: reservation.seatIds[0],
      status: type === "ticket.purchased" ? "paid" : "expired",
      expiresAt: new Date(reservation.expiresAt).toISOString(),
      channel: reservation.channel ?? "api",
      ...(type === "ticket.purchased" ? { code: reservation.code } : {}),
    },
  };
}

function ensureIndexes(db: Db): Promise<void> {
  if (!global._partnerDeliveryIndexes) {
    global._partnerDeliveryIndexes = db
      .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
      .createIndex({ status: 1, nextAttemptAt: 1 })
      .then(() => undefined)
      .catch((error) => {
        global._partnerDeliveryIndexes = undefined;
        console.warn("[partner-events] Failed to create indexes:", error);
      });
  }
  return global._partnerDeliveryIndexes;
}

/**
 * Queues an event for every active webhook of the reservation's partner and kicks off
 * delivery in the background. No-op for reservations not made through a partner key.
 * Never throws: a broken outbox must not undo or fail a sale or an expiry.
 */
export async function emitPartnerEvent(type: PartnerEventType, reservation: ReservationDocument): Promise<void> {
  const partnerId = reservation.partnerId;
  if (!partnerId) return;

  try {
    const webhooks = await getActiveWebhooks(partnerId);
    if (webhooks.length === 0) return;

    const now = new Date();
    const payload = buildEventPayload(type, reservation, now);
    const body = JSON.stringify(payload);
    const rows: PartnerEventDeliveryDocument[] = webhooks.map((webhook) => ({
      _id: `${payload.id}:${webhook._id}`,
      partnerId,
      webhookId: webhook._id,
      eventId: payload.id,
      eventType: type,
      body,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
    }));

    const db = await getDb();
    if (db) {
      await ensureIndexes(db);
      await db
        .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
        .insertMany(rows, { ordered: false })
        .catch((error) => {
          // Duplicate _id = this event was already queued for that webhook; anything else is real.
          const writeErrors = (error as { writeErrors?: { code?: number }[] }).writeErrors;
          if (!writeErrors || writeErrors.some((e) => e.code !== 11000)) throw error;
        });
    } else {
      const store = getDeliveryMemoryStore();
      for (const row of rows) {
        if (!store.some((d) => d._id === row._id)) store.push(row);
      }
    }

    runInBackground("partner-dispatch", () => dispatchPendingDeliveries({ budgetMs: dispatchBudgetMs() }));
  } catch (error) {
    console.error(`[partner-events] Failed to queue ${type} for reservation ${reservation._id}:`, error);
  }
}

async function claimNextDue(db: Db | null, now: Date): Promise<PartnerEventDeliveryDocument | null> {
  const lockedUntil = new Date(now.getTime() + CLAIM_MS);
  if (db) {
    return db.collection<PartnerEventDeliveryDocument>("partnerEventDeliveries").findOneAndUpdate(
      {
        status: "pending",
        nextAttemptAt: { $lte: now },
        $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lte: now } }],
      },
      { $set: { lockedUntil } },
      { sort: { nextAttemptAt: 1 }, returnDocument: "after" }
    );
  }
  // Synchronous find-and-mark, so concurrent dispatchers in one process can't claim the same row.
  const row = getDeliveryMemoryStore()
    .filter(
      (d) =>
        d.status === "pending" &&
        d.nextAttemptAt <= now &&
        (!d.lockedUntil || d.lockedUntil <= now)
    )
    .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())[0];
  if (!row) return null;
  row.lockedUntil = lockedUntil;
  return row;
}

async function saveOutcome(
  db: Db | null,
  row: PartnerEventDeliveryDocument,
  patch: Partial<PartnerEventDeliveryDocument>
): Promise<void> {
  if (db) {
    await db
      .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
      .updateOne({ _id: row._id }, { $set: patch, $unset: { lockedUntil: "" } });
    return;
  }
  Object.assign(row, patch);
  delete row.lockedUntil;
}

async function nextPendingAt(db: Db | null): Promise<Date | null> {
  if (db) {
    const next = await db
      .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
      .find({ status: "pending" })
      .sort({ nextAttemptAt: 1 })
      .limit(1)
      .next();
    return next?.nextAttemptAt ?? null;
  }
  const pending = getDeliveryMemoryStore().filter((d) => d.status === "pending");
  if (pending.length === 0) return null;
  return new Date(Math.min(...pending.map((d) => d.nextAttemptAt.getTime())));
}

type AttemptResult = { ok: true; status: number } | { ok: false; status?: number; error: string };

async function attemptDelivery(row: PartnerEventDeliveryDocument, url: string, secret: string): Promise<AttemptResult> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "KinoGwiazda-Webhooks/1.0",
        "X-Timestamp": timestamp,
        "X-Signature": signPayload(secret, timestamp, row.body),
        "X-Event-Id": row.eventId,
        "X-Event-Type": row.eventType,
      },
      body: row.body,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status };
    return { ok: false, status: response.status, error: `HTTP ${response.status}` };
  } catch (error) {
    const name = (error as { name?: string }).name;
    return { ok: false, error: name === "TimeoutError" ? "timeout" : (error as Error).message ?? "network error" };
  }
}

async function processDelivery(db: Db | null, row: PartnerEventDeliveryDocument): Promise<DeliveryStatus> {
  const webhook = await getWebhook(row.webhookId);
  if (!webhook || !webhook.active) {
    await saveOutcome(db, row, { status: "cancelled", lastError: "webhook disabled" });
    return "cancelled";
  }

  const attempts = row.attempts + 1;
  let result: AttemptResult;
  try {
    await assertDeliverableUrl(webhook.url);
    result = await attemptDelivery(row, webhook.url, webhook.secret);
  } catch (error) {
    result = { ok: false, error: (error as Error).message };
  }

  if (result.ok) {
    await saveOutcome(db, row, { status: "delivered", attempts, lastStatus: result.status, deliveredAt: new Date() });
    return "delivered";
  }

  const exhausted = attempts >= MAX_ATTEMPTS;
  await saveOutcome(db, row, {
    status: exhausted ? "failed" : "pending",
    attempts,
    lastStatus: result.status,
    lastError: result.error,
    nextAttemptAt: new Date(Date.now() + (BACKOFF_MS[attempts - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1])),
  });
  return exhausted ? "failed" : "pending";
}

export interface DispatchSummary {
  delivered: number;
  retrying: number;
  failed: number;
  cancelled: number;
}

/**
 * Sends every due delivery. With `budgetMs`, keeps the worker alive that long to also make
 * short-backoff retries (10 s, 30 s) right away instead of waiting for the next trigger.
 */
export async function dispatchPendingDeliveries({ budgetMs = 0 }: { budgetMs?: number } = {}): Promise<DispatchSummary> {
  const db = await getDb();
  const deadline = Date.now() + budgetMs;
  const summary: DispatchSummary = { delivered: 0, retrying: 0, failed: 0, cancelled: 0 };

  for (let iteration = 0; iteration < 200; iteration++) {
    const row = await claimNextDue(db, new Date());
    if (row) {
      const outcome = await processDelivery(db, row);
      if (outcome === "pending") summary.retrying++;
      else summary[outcome]++;
      continue;
    }

    const next = await nextPendingAt(db);
    if (!next || next.getTime() > deadline || Date.now() >= deadline) break;
    await sleep(Math.max(250, next.getTime() - Date.now()));
  }

  return summary;
}
