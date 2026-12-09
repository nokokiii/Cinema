// Etap V: 60 requests per minute per API key, shared by the REST API and the MCP endpoint.
//
// Exact sliding window: a request is allowed when fewer than `limit` requests were accepted
// in the preceding 60 s. Unlike the per-IP fixed window used for the public site (Etap I),
// a sliding window can't be beaten by bursting across a window boundary (2x limit in ~1 s).
//
// The window lives in MongoDB when available so every serverless instance shares one counter
// per key (an in-process counter would multiply the limit by the number of warm instances).
// The check-and-record runs as a single atomic pipeline update, so concurrent requests can't
// both take the last slot. Without MongoDB the same algorithm runs in memory.
import type { Db } from "mongodb";
import { getDb } from "./mongodb";

export const PARTNER_RATE_LIMIT = { limit: 60, windowMs: 60_000 } as const;

export interface PartnerRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  // Epoch ms at which the oldest counted request leaves the window (a slot frees up).
  resetAt: number;
}

interface RateLimitDocument {
  _id: string;
  hits: Date[];
  allowed?: boolean;
}

declare global {
  var _partnerRateLimitStore: Map<string, number[]> | undefined;
}

function memoryStore(): Map<string, number[]> {
  if (!global._partnerRateLimitStore) global._partnerRateLimitStore = new Map();
  return global._partnerRateLimitStore;
}

function summarize(hits: number[], allowed: boolean, now: number): PartnerRateLimitResult {
  const { limit, windowMs } = PARTNER_RATE_LIMIT;
  const oldest = hits.length > 0 ? Math.min(...hits) : now;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - hits.length),
    resetAt: oldest + windowMs,
  };
}

/** In-memory variant; synchronous, so concurrent calls in one process can't interleave. */
export function consumePartnerRateLimitInMemory(partnerId: string, now: number = Date.now()): PartnerRateLimitResult {
  const { limit, windowMs } = PARTNER_RATE_LIMIT;
  const store = memoryStore();
  const hits = (store.get(partnerId) ?? []).filter((t) => t > now - windowMs);
  const allowed = hits.length < limit;
  if (allowed) hits.push(now);
  store.set(partnerId, hits);
  return summarize(hits, allowed, now);
}

async function consumeInMongo(db: Db, partnerId: string, now: number): Promise<PartnerRateLimitResult> {
  const { limit, windowMs } = PARTNER_RATE_LIMIT;
  const nowDate = new Date(now);
  const windowStart = new Date(now - windowMs);

  const doc = await db.collection<RateLimitDocument>("partnerRateLimits").findOneAndUpdate(
    { _id: partnerId },
    [
      {
        $set: {
          hits: {
            $filter: { input: { $ifNull: ["$hits", []] }, cond: { $gt: ["$$this", windowStart] } },
          },
        },
      },
      { $set: { allowed: { $lt: [{ $size: "$hits" }, limit] } } },
      {
        $set: {
          hits: { $cond: ["$allowed", { $concatArrays: ["$hits", [nowDate]] }, "$hits"] },
        },
      },
    ],
    { upsert: true, returnDocument: "after" }
  );

  const hits = (doc?.hits ?? []).map((d) => new Date(d).getTime());
  return summarize(hits, doc?.allowed ?? true, now);
}

export async function consumePartnerRateLimit(partnerId: string, now: number = Date.now()): Promise<PartnerRateLimitResult> {
  const db = await getDb();
  if (db) {
    try {
      return await consumeInMongo(db, partnerId, now);
    } catch (error) {
      console.warn("[partner-rate-limit] MongoDB unavailable, using in-memory window:", error);
    }
  }
  return consumePartnerRateLimitInMemory(partnerId, now);
}

export function partnerRateLimitHeaders(result: PartnerRateLimitResult, now: number = Date.now()): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(Math.ceil(result.resetAt / 1000)),
  };
  if (!result.allowed) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil((result.resetAt - now) / 1000)));
  }
  return headers;
}
