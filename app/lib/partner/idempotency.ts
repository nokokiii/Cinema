// Etap V: Idempotency-Key for POST /api/partner/v1/reservations, modelled on Stripe's:
// - the first request with a key runs and its response (status + body) is stored for 24 h;
// - a retry with the same key and the same body gets the stored response back verbatim,
//   with `Idempotent-Replayed: true`, and nothing is executed again;
// - the same key with a different body is a client bug -> 422 idempotency_key_reused;
// - a retry while the first request is still running -> 409 idempotency_key_in_use;
// - 5xx outcomes are not stored, so the client can retry them with the same key.
// Keys are scoped per partner, so two partners can never collide on the same key.
import { createHash } from "crypto";
import type { Db } from "mongodb";
import { getDb } from "../mongodb";
import { PartnerError } from "./errors";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
// An in-progress lock older than this is assumed to belong to a crashed request and is taken over.
const STALE_LOCK_MS = 60_000;
const KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

export interface StoredResponse {
  status: number;
  body: unknown;
}

interface IdempotencyDocument {
  _id: string;
  partnerId: string;
  requestHash: string;
  state: "in_progress" | "done";
  response?: StoredResponse;
  createdAt: Date;
  lockedAt: Date;
}

export interface IdempotentOutcome extends StoredResponse {
  replayed: boolean;
}

declare global {
  var _partnerIdempotencyStore: Map<string, IdempotencyDocument> | undefined;
  var _partnerIdempotencyIndexes: Promise<void> | undefined;
}

export function validateIdempotencyKey(key: string): void {
  if (!KEY_PATTERN.test(key)) {
    throw new PartnerError(
      400,
      "validation_error",
      "Idempotency-Key must be 1-255 printable ASCII characters without spaces"
    );
  }
}

/** Order-independent hash of the request body, so `{a,b}` and `{b,a}` count as the same request. */
export function hashRequestBody(body: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((k) => [k, canonical((value as Record<string, unknown>)[k])])
      );
    }
    return value;
  };
  return createHash("sha256").update(JSON.stringify(canonical(body) ?? null)).digest("hex");
}

function memoryStore(): Map<string, IdempotencyDocument> {
  if (!global._partnerIdempotencyStore) global._partnerIdempotencyStore = new Map();
  return global._partnerIdempotencyStore;
}

function ensureIndexes(db: Db): Promise<void> {
  if (!global._partnerIdempotencyIndexes) {
    global._partnerIdempotencyIndexes = db
      .collection<IdempotencyDocument>("partnerIdempotencyKeys")
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: IDEMPOTENCY_TTL_MS / 1000 })
      .then(() => undefined)
      .catch((error) => {
        global._partnerIdempotencyIndexes = undefined;
        console.warn("[idempotency] Failed to create TTL index:", error);
      });
  }
  return global._partnerIdempotencyIndexes;
}

function conflictFor(existing: IdempotencyDocument, requestHash: string, now: number): IdempotentOutcome | "takeover" {
  if (existing.requestHash !== requestHash) {
    throw new PartnerError(
      422,
      "idempotency_key_reused",
      "This Idempotency-Key was already used with a different request body"
    );
  }
  if (existing.state === "done" && existing.response) {
    return { ...existing.response, replayed: true };
  }
  if (now - new Date(existing.lockedAt).getTime() > STALE_LOCK_MS) return "takeover";
  throw new PartnerError(
    409,
    "idempotency_key_in_use",
    "A request with this Idempotency-Key is still being processed, retry shortly"
  );
}

/**
 * Runs `operation` at most once per (partner, key). `operation` returns the HTTP outcome to
 * store; a thrown PartnerError is converted by the caller and treated like a returned 4xx.
 */
export async function runIdempotent(
  partnerId: string,
  key: string,
  body: unknown,
  operation: () => Promise<StoredResponse>
): Promise<IdempotentOutcome> {
  validateIdempotencyKey(key);
  const id = `${partnerId}:${key}`;
  const requestHash = hashRequestBody(body);
  const db = await getDb();
  return db
    ? runInMongo(db, id, partnerId, requestHash, operation)
    : runInMemory(id, partnerId, requestHash, operation);
}

async function finishWith(
  operation: () => Promise<StoredResponse>,
  store: (response: StoredResponse) => Promise<void>,
  release: () => Promise<void>
): Promise<IdempotentOutcome> {
  let response: StoredResponse;
  try {
    response = await operation();
  } catch (error) {
    if (error instanceof PartnerError && error.status < 500) {
      response = { status: error.status, body: { error: { code: error.code, message: error.message } } };
    } else {
      await release();
      throw error;
    }
  }
  if (response.status >= 500) {
    await release();
  } else {
    await store(response);
  }
  return { ...response, replayed: false };
}

async function runInMongo(
  db: Db,
  id: string,
  partnerId: string,
  requestHash: string,
  operation: () => Promise<StoredResponse>
): Promise<IdempotentOutcome> {
  await ensureIndexes(db);
  const collection = db.collection<IdempotencyDocument>("partnerIdempotencyKeys");
  const now = new Date();
  let lockedAt = now;

  try {
    await collection.insertOne({ _id: id, partnerId, requestHash, state: "in_progress", createdAt: now, lockedAt: now });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const existing = await collection.findOne({ _id: id });
    if (!existing) return runInMongo(db, id, partnerId, requestHash, operation); // expired in between
    const outcome = conflictFor(existing, requestHash, now.getTime());
    if (outcome !== "takeover") return outcome;
    const taken = await collection.findOneAndUpdate(
      { _id: id, state: "in_progress", lockedAt: existing.lockedAt },
      { $set: { lockedAt: now } }
    );
    if (!taken) {
      throw new PartnerError(409, "idempotency_key_in_use", "A request with this Idempotency-Key is still being processed, retry shortly");
    }
    lockedAt = now;
  }

  return finishWith(
    operation,
    async (response) => {
      await collection.updateOne({ _id: id, lockedAt }, { $set: { state: "done", response } });
    },
    async () => {
      await collection.deleteOne({ _id: id, state: "in_progress", lockedAt });
    }
  );
}

async function runInMemory(
  id: string,
  partnerId: string,
  requestHash: string,
  operation: () => Promise<StoredResponse>
): Promise<IdempotentOutcome> {
  const store = memoryStore();
  const now = Date.now();
  for (const [key, doc] of store) {
    if (now - doc.createdAt.getTime() > IDEMPOTENCY_TTL_MS) store.delete(key);
  }

  const existing = store.get(id);
  if (existing) {
    const outcome = conflictFor(existing, requestHash, now);
    if (outcome !== "takeover") return outcome;
  }
  // Synchronous check-and-claim (no await since the lookup), so concurrent calls can't both claim.
  const doc: IdempotencyDocument = {
    _id: id,
    partnerId,
    requestHash,
    state: "in_progress",
    createdAt: new Date(now),
    lockedAt: new Date(now),
  };
  store.set(id, doc);

  return finishWith(
    operation,
    async (response) => {
      if (store.get(id) === doc) Object.assign(doc, { state: "done", response });
    },
    async () => {
      if (store.get(id) === doc) store.delete(id);
    }
  );
}
