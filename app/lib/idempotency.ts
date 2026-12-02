// Etap V: Stripe-style Idempotency-Key for partner POST requests.
//  - same key + same request  -> the stored response is replayed (status and body)
//  - same key + other request -> 422 idempotency_key_reused
//  - same key while the first request is still running -> 409 idempotency_key_in_use
//  - keys are scoped per partner and endpoint, kept for 24 h; 5xx results are not stored, so
//    the partner can retry after a server error.
import { createHash } from "crypto";
import { getDb } from "./mongodb";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IN_FLIGHT_TIMEOUT_MS = 60_000;
const KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

interface IdempotencyRecord {
  _id: string;
  requestHash: string;
  state: "in_flight" | "done";
  status?: number;
  body?: unknown;
  createdAt: Date;
  expiresAt: Date;
}

declare global {
  var _idempotencyStore: Map<string, IdempotencyRecord> | undefined;
}

function memory(): Map<string, IdempotencyRecord> {
  if (!global._idempotencyStore) global._idempotencyStore = new Map();
  return global._idempotencyStore;
}

export function isValidIdempotencyKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

export function hashRequest(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

// Key order must not matter: {a,b} and {b,a} are the same request.
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export type IdempotencyBegin =
  | { kind: "new" }
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "conflict"; code: "idempotency_key_reused" | "idempotency_key_in_use" };

/** Atomically claims the key, or reports how an earlier request with it went. */
export async function beginIdempotentRequest(scope: string, requestHash: string): Promise<IdempotencyBegin> {
  const now = new Date();
  const record: IdempotencyRecord = {
    _id: scope,
    requestHash,
    state: "in_flight",
    createdAt: now,
    expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
  };

  const db = await getDb();
  let existing: IdempotencyRecord | null = null;

  if (db) {
    const collection = db.collection<IdempotencyRecord>("idempotencyKeys");
    await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => undefined);
    // Remove a stale record (expired, or stuck in flight after a crash) so the key can be reused.
    await collection.deleteOne({
      _id: scope,
      $or: [
        { expiresAt: { $lte: now } },
        { state: "in_flight", createdAt: { $lte: new Date(now.getTime() - IN_FLIGHT_TIMEOUT_MS) } },
      ],
    });
    try {
      await collection.insertOne(record);
      return { kind: "new" };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      existing = await collection.findOne({ _id: scope });
      if (!existing) return beginIdempotentRequest(scope, requestHash);
    }
  } else {
    const store = memory();
    const found = store.get(scope);
    const stale =
      found &&
      (found.expiresAt <= now ||
        (found.state === "in_flight" && found.createdAt.getTime() <= now.getTime() - IN_FLIGHT_TIMEOUT_MS));
    if (!found || stale) {
      store.set(scope, record);
      return { kind: "new" };
    }
    existing = found;
  }

  if (existing.requestHash !== requestHash) return { kind: "conflict", code: "idempotency_key_reused" };
  if (existing.state === "in_flight") return { kind: "conflict", code: "idempotency_key_in_use" };
  return { kind: "replay", status: existing.status!, body: existing.body };
}

/** Stores the response for replay; 5xx results release the key instead. */
export async function completeIdempotentRequest(scope: string, status: number, body: unknown): Promise<void> {
  const db = await getDb();
  if (status >= 500) {
    if (db) await db.collection<IdempotencyRecord>("idempotencyKeys").deleteOne({ _id: scope, state: "in_flight" });
    else memory().delete(scope);
    return;
  }
  if (db) {
    await db
      .collection<IdempotencyRecord>("idempotencyKeys")
      .updateOne({ _id: scope }, { $set: { state: "done", status, body } });
    return;
  }
  const record = memory().get(scope);
  if (record) Object.assign(record, { state: "done", status, body });
}
