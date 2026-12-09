// Etap V Karta B: partner webhooks. A partner registers a URL and gets ticket.purchased /
// reservation.expired for reservations made with its key (REST API and MCP alike).
//
// Internal contract: events-service calls notifyPartnerOfTransition() from the one place each
// transition happens (purchaseReservation's first transition, finalizeExpiredReservation's
// winning call), so every path that sells or expires a reservation is covered exactly once.
// Events go into an outbox first (one row per event x webhook) and are sent after the
// response, so a slow or broken partner endpoint can never fail or slow down a sale.
import { createHash, createHmac, randomBytes } from "crypto";
import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";
import { after } from "next/server";
import { getDb } from "./mongodb";
import { ReservationDocument } from "./types";

export type PartnerEventType = "ticket.purchased" | "reservation.expired";

export interface PartnerWebhookDocument {
  _id: string;
  partnerId: string;
  url: string;
  secret: string;
  active: boolean;
  createdAt: Date;
  disabledAt?: Date;
}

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
    code?: string;
  };
}

type DeliveryStatus = "pending" | "delivered" | "failed" | "cancelled";

export interface PartnerEventDeliveryDocument {
  _id: string; // `${eventId}:${webhookId}` - re-emitting the same event is a no-op
  eventId: string;
  webhookId: string;
  partnerId: string;
  body: string; // exact JSON that gets signed and sent, identical on every retry
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date;
  createdAt: Date;
  lastError?: string;
  deliveredAt?: Date;
}

export const WEBHOOK_ID_PATTERN = /^wh_[0-9a-f]{24}$/;
const MAX_ATTEMPTS = 6;
// Delay before attempt N+1, in seconds, after N failed attempts.
const RETRY_DELAYS_SECONDS = [2, 10, 60, 600, 3600];
const DELIVERY_TIMEOUT_MS = 5000;
// A claimed delivery is invisible to other dispatchers for this long, so `after()` and a
// concurrent sweep never send the same attempt twice.
const CLAIM_MS = 30_000;
const MAX_URL_LENGTH = 2048;

declare global {
  var _partnerWebhookStore:
    | { webhooks: PartnerWebhookDocument[]; deliveries: PartnerEventDeliveryDocument[] }
    | undefined;
}

function memory() {
  if (!global._partnerWebhookStore) global._partnerWebhookStore = { webhooks: [], deliveries: [] };
  return global._partnerWebhookStore;
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/** hex HMAC-SHA256 of "<timestamp>.<body>" - the same scheme Stripe uses for its webhooks. */
export function signPartnerPayload(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// URL validation (SSRF)
// ---------------------------------------------------------------------------

function allowPrivateTargets(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.PARTNER_WEBHOOKS_ALLOW_PRIVATE === "true";
}

// Ranges are matched by BlockList on the parsed address, not on its spelling: the URL parser
// rewrites [::ffff:127.0.0.1] as [::ffff:7f00:1], which a text prefix check would miss.
const PRIVATE_IPV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  PRIVATE_IPV4.addSubnet(network, prefix, "ipv4");
}

// Kept apart from PRIVATE_IPV4 because BlockList also applies IPv6 rules to IPv4 addresses
// (as ::ffff:a.b.c.d), so one shared list with ::ffff:0:0/96 would block every IPv4 address.
const PRIVATE_IPV6 = new BlockList();
for (const [network, prefix] of [
  ["::", 96], // unspecified, loopback and IPv4-compatible (::a.b.c.d)
  ["::ffff:0:0", 96], // IPv4-mapped
  ["64:ff9b::", 96], // NAT64, embeds an IPv4 address
  ["64:ff9b:1::", 48],
  ["100::", 64], // discard
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, embeds an IPv4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  PRIVATE_IPV6.addSubnet(network, prefix, "ipv6");
}

export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return PRIVATE_IPV4.check(ip, "ipv4");
  if (version === 6) return PRIVATE_IPV6.check(ip, "ipv6");
  return false;
}

/** Synchronous shape checks. Returns an error message, or null when the URL is acceptable. */
export function checkWebhookUrlShape(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return "url must be a non-empty string";
  if (value.length > MAX_URL_LENGTH) return `url must be at most ${MAX_URL_LENGTH} characters`;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "url must be an absolute URL";
  }

  if (url.username || url.password) return "url must not contain credentials";

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocalHost = host === "localhost" || host.endsWith(".localhost") || isPrivateAddress(host);

  if (url.protocol === "https:") {
    if (isLocalHost && !allowPrivateTargets()) return "url must point to a public host";
    return null;
  }
  if (url.protocol === "http:" && allowPrivateTargets()) return null;
  return "url must use https";
}

/** Shape checks plus DNS resolution, so a public name pointing at a private IP is rejected too. */
export async function validateWebhookUrl(value: unknown): Promise<string | null> {
  const shapeError = checkWebhookUrlShape(value);
  if (shapeError) return shapeError;
  if (allowPrivateTargets()) return null;

  const host = new URL(value as string).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return null; // literal IPs were already checked above
  try {
    const addresses = await lookup(host, { all: true });
    if (addresses.length === 0) return "url host does not resolve";
    if (addresses.some((a) => isPrivateAddress(a.address))) return "url must point to a public host";
  } catch {
    return "url host does not resolve";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export async function registerWebhook(
  partnerId: string,
  url: string
): Promise<{ webhookId: string; secret: string }> {
  const webhook: PartnerWebhookDocument = {
    _id: `wh_${randomBytes(12).toString("hex")}`,
    partnerId,
    url,
    secret: `whsec_${randomBytes(24).toString("hex")}`,
    active: true,
    createdAt: new Date(),
  };

  const db = await getDb();
  if (db) {
    const collection = db.collection<PartnerWebhookDocument>("partnerWebhooks");
    await collection.createIndex({ partnerId: 1, active: 1 }).catch(() => undefined);
    await collection.insertOne(webhook);
  } else {
    memory().webhooks.push(webhook);
  }

  return { webhookId: webhook._id, secret: webhook.secret };
}

/**
 * Disables a webhook owned by this partner. Pending deliveries to it are cancelled at send
 * time. Throws WEBHOOK_NOT_FOUND for unknown ids and for other partners' webhooks alike.
 */
export async function disableWebhook(partnerId: string, webhookId: string): Promise<void> {
  const db = await getDb();
  const now = new Date();

  if (db) {
    const result = await db
      .collection<PartnerWebhookDocument>("partnerWebhooks")
      .updateOne({ _id: webhookId, partnerId }, [
        { $set: { active: false, disabledAt: { $ifNull: ["$disabledAt", now] } } },
      ]);
    if (result.matchedCount === 0) throw new Error("WEBHOOK_NOT_FOUND");
    return;
  }

  const webhook = memory().webhooks.find((w) => w._id === webhookId && w.partnerId === partnerId);
  if (!webhook) throw new Error("WEBHOOK_NOT_FOUND");
  webhook.active = false;
  webhook.disabledAt ??= now;
}

async function getWebhook(webhookId: string): Promise<PartnerWebhookDocument | null> {
  const db = await getDb();
  if (db) return db.collection<PartnerWebhookDocument>("partnerWebhooks").findOne({ _id: webhookId });
  return memory().webhooks.find((w) => w._id === webhookId) ?? null;
}

async function getActiveWebhooks(partnerId: string): Promise<PartnerWebhookDocument[]> {
  const db = await getDb();
  if (db) {
    return db.collection<PartnerWebhookDocument>("partnerWebhooks").find({ partnerId, active: true }).toArray();
  }
  return memory().webhooks.filter((w) => w.partnerId === partnerId && w.active);
}

// ---------------------------------------------------------------------------
// Emitting
// ---------------------------------------------------------------------------

/** Stable per (type, reservation): a reservation is sold or expires at most once. */
function eventIdFor(type: PartnerEventType, reservationId: string): string {
  return `evt_${createHash("sha256").update(`${type}:${reservationId}`).digest("hex").slice(0, 24)}`;
}

export function buildPartnerEvent(
  reservation: ReservationDocument,
  type: PartnerEventType,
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
      ...(type === "ticket.purchased" ? { code: reservation.code } : {}),
    },
  };
}

/**
 * Queues an event for every active webhook of the reservation's partner and schedules the
 * send. No-op for public reservations. Never throws: a notification problem must not undo or
 * fail the sale / expiry that triggered it.
 */
export async function notifyPartnerOfTransition(
  reservation: ReservationDocument,
  type: PartnerEventType
): Promise<void> {
  if (!reservation.partnerId) return;

  try {
    const webhooks = await getActiveWebhooks(reservation.partnerId);
    if (webhooks.length === 0) return;

    const now = new Date();
    const event = buildPartnerEvent(reservation, type, now);
    const body = JSON.stringify(event);
    const deliveries: PartnerEventDeliveryDocument[] = webhooks.map((webhook) => ({
      _id: `${event.id}:${webhook._id}`,
      eventId: event.id,
      webhookId: webhook._id,
      partnerId: reservation.partnerId!,
      body,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
    }));

    const db = await getDb();
    if (db) {
      await db
        .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
        .insertMany(deliveries, { ordered: false })
        .catch((error: { code?: number; writeErrors?: unknown }) => {
          // Duplicate _id = this exact event was already queued; anything else is real.
          if (error?.code !== 11000) throw error;
        });
    } else {
      const store = memory().deliveries;
      for (const delivery of deliveries) {
        if (!store.some((d) => d._id === delivery._id)) store.push(delivery);
      }
    }

    scheduleDispatch(deliveries.map((d) => d._id));
  } catch (error) {
    console.error(`[partner-webhooks] Failed to queue ${type} for ${reservation._id}:`, error);
  }
}

/** Runs the send after the HTTP response is finished; falls back to fire-and-forget. */
function scheduleDispatch(deliveryIds: string[]): void {
  const task = () => dispatchWithQuickRetries(deliveryIds);
  try {
    after(task);
  } catch {
    // Outside a request scope (scripts, unit tests).
    void task().catch((error) => console.error("[partner-webhooks] Dispatch failed:", error));
  }
}

// unref: a pending quick retry must not keep a script or test process alive on its own.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/** First attempt right away, plus the short retries (2 s, 10 s) inside the same invocation. */
async function dispatchWithQuickRetries(deliveryIds: string[]): Promise<void> {
  let remaining = deliveryIds;
  for (let round = 0; round < 3 && remaining.length > 0; round++) {
    if (round > 0) await sleep(RETRY_DELAYS_SECONDS[round - 1] * 1000);
    const results = await Promise.all(remaining.map((id) => attemptDelivery(id)));
    remaining = remaining.filter((_, i) => results[i] === "retry");
  }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function claimDelivery(deliveryId: string, now: Date): Promise<PartnerEventDeliveryDocument | null> {
  const db = await getDb();
  const claimUntil = new Date(now.getTime() + CLAIM_MS);
  if (db) {
    return db
      .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
      .findOneAndUpdate(
        { _id: deliveryId, status: "pending", nextAttemptAt: { $lte: now } },
        { $set: { nextAttemptAt: claimUntil } },
        { returnDocument: "before" }
      );
  }
  const delivery = memory().deliveries.find((d) => d._id === deliveryId);
  if (!delivery || delivery.status !== "pending" || delivery.nextAttemptAt > now) return null;
  const snapshot = { ...delivery };
  delivery.nextAttemptAt = claimUntil;
  return snapshot;
}

async function saveDelivery(deliveryId: string, patch: Partial<PartnerEventDeliveryDocument>): Promise<void> {
  const db = await getDb();
  if (db) {
    await db.collection<PartnerEventDeliveryDocument>("partnerEventDeliveries").updateOne({ _id: deliveryId }, { $set: patch });
    return;
  }
  const delivery = memory().deliveries.find((d) => d._id === deliveryId);
  if (delivery) Object.assign(delivery, patch);
}

/**
 * Sends one delivery attempt if it's due. Returns "retry" when a quick retry may help,
 * otherwise "done" (delivered, failed for good, cancelled, not due, or claimed elsewhere).
 */
export async function attemptDelivery(deliveryId: string): Promise<"done" | "retry"> {
  const now = new Date();
  const delivery = await claimDelivery(deliveryId, now);
  if (!delivery) return "done";

  const webhook = await getWebhook(delivery.webhookId);
  if (!webhook || !webhook.active) {
    await saveDelivery(deliveryId, { status: "cancelled", lastError: "webhook disabled" });
    return "done";
  }

  const attempts = delivery.attempts + 1;
  let error: string | null = await validateWebhookUrl(webhook.url);

  if (!error) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      const response = await fetch(webhook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "KinoGwiazda-Webhooks/1.0",
          "X-Timestamp": timestamp,
          "X-Signature": signPartnerPayload(webhook.secret, timestamp, delivery.body),
          "X-Event-Id": delivery.eventId,
        },
        body: delivery.body,
        redirect: "manual",
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        await saveDelivery(deliveryId, { status: "delivered", attempts, deliveredAt: new Date(), lastError: undefined });
        return "done";
      }
      error = `HTTP ${response.status}`;
    } catch (fetchError) {
      error = fetchError instanceof Error ? fetchError.message : String(fetchError);
    }
  }

  if (attempts >= MAX_ATTEMPTS) {
    await saveDelivery(deliveryId, { status: "failed", attempts, lastError: error });
    console.warn(`[partner-webhooks] Giving up on ${deliveryId} after ${attempts} attempts: ${error}`);
    return "done";
  }

  const delaySeconds = RETRY_DELAYS_SECONDS[attempts - 1] ?? RETRY_DELAYS_SECONDS.at(-1)!;
  await saveDelivery(deliveryId, {
    attempts,
    lastError: error,
    nextAttemptAt: new Date(Date.now() + delaySeconds * 1000),
  });
  return "retry";
}

/** Retries every pending delivery that's due. Called by the throttled sweep and the cron. */
export async function retryDueDeliveries(limit = 50): Promise<number> {
  const now = new Date();
  const db = await getDb();
  const due = db
    ? await db
        .collection<PartnerEventDeliveryDocument>("partnerEventDeliveries")
        .find({ status: "pending", nextAttemptAt: { $lte: now } }, { projection: { _id: 1 } })
        .limit(limit)
        .toArray()
    : memory()
        .deliveries.filter((d) => d.status === "pending" && d.nextAttemptAt <= now)
        .slice(0, limit);

  await Promise.all(due.map((d) => attemptDelivery(d._id)));
  return due.length;
}
