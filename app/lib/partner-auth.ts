// Etap V: partner API keys, `{ error: { code, message } }` responses and the per-key rate
// limit. Shared by the partner REST API (/api/partner/v1) and the MCP server (/api/mcp), so a
// key has one 60 req/min budget across both.
import { createHash, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { consumeRateLimit, RateLimitRule } from "./rate-limit";

export interface Partner {
  id: string;
}

export const PARTNER_RATE_LIMIT: RateLimitRule = { limit: 60, windowMs: 60_000 };

// Only used outside production when PARTNER_API_KEYS is unset, so local dev and the
// integration tests work out of the box. Production must configure real keys.
const DEV_PARTNER_KEYS = "partner-a=pk_test_partner_a_local,partner-b=pk_test_partner_b_local";

const PARTNER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

interface KeyEntry {
  partnerId: string;
  hash: Buffer;
}

declare global {
  var _partnerKeyCache: { source: string; entries: KeyEntry[] } | undefined;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Parses `PARTNER_API_KEYS` ("partner-a=<key>,partner-b=<key>") into hashed entries. Keys are
 * kept only as hashes in memory and compared in constant time.
 */
function getKeyEntries(): KeyEntry[] {
  const configured = process.env.PARTNER_API_KEYS?.trim();
  const source = configured || (process.env.NODE_ENV === "production" ? "" : DEV_PARTNER_KEYS);

  if (global._partnerKeyCache?.source === source) return global._partnerKeyCache.entries;

  const entries: KeyEntry[] = [];
  for (const pair of source.split(",")) {
    const separator = pair.indexOf("=");
    if (separator <= 0) continue;
    const partnerId = pair.slice(0, separator).trim();
    const key = pair.slice(separator + 1).trim();
    if (!PARTNER_ID_PATTERN.test(partnerId) || key.length < 16) {
      console.warn(`[partner-auth] Ignoring invalid PARTNER_API_KEYS entry for "${partnerId}"`);
      continue;
    }
    entries.push({ partnerId, hash: sha256(key) });
  }

  global._partnerKeyCache = { source, entries };
  return entries;
}

/** Resolves a raw API key to its partner, or null. Every entry is compared, in constant time. */
export function findPartnerByKey(key: string): Partner | null {
  const candidate = sha256(key);
  let match: string | null = null;
  for (const entry of getKeyEntries()) {
    if (timingSafeEqual(candidate, entry.hash)) match = entry.partnerId;
  }
  return match ? { id: match } : null;
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

export function partnerError(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>
): NextResponse {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

/**
 * Authenticates the request and charges one request against the partner's rate limit.
 * Unauthenticated requests are rejected before touching any partner's quota.
 */
export function authenticatePartner(
  request: Request
): { ok: true; partner: Partner } | { ok: false; response: NextResponse } {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      ok: false,
      response: partnerError(401, "unauthorized", "Missing API key. Send it as Authorization: Bearer <key>", {
        "WWW-Authenticate": 'Bearer realm="partner-api"',
      }),
    };
  }

  const partner = findPartnerByKey(token);
  if (!partner) {
    return {
      ok: false,
      response: partnerError(401, "unauthorized", "Invalid API key", {
        "WWW-Authenticate": 'Bearer realm="partner-api", error="invalid_token"',
      }),
    };
  }

  if (process.env.PARTNER_RATE_LIMIT_DISABLED !== "true") {
    const result = consumeRateLimit(`partner:${partner.id}`, PARTNER_RATE_LIMIT);
    const resetSeconds = String(Math.ceil(result.resetAt / 1000));
    if (!result.allowed) {
      const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
      return {
        ok: false,
        response: partnerError(429, "rate_limited", "Rate limit of 60 requests per minute exceeded", {
          "Retry-After": String(retryAfter),
          "X-RateLimit-Limit": String(PARTNER_RATE_LIMIT.limit),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": resetSeconds,
        }),
      };
    }
  }

  return { ok: true, partner };
}

// Service-layer error messages (thrown as `new Error(CODE)`) mapped to partner error codes.
const SERVICE_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  EVENT_NOT_FOUND: { status: 404, code: "event_not_found", message: "Event not found" },
  SEAT_INVALID: { status: 400, code: "seat_invalid", message: "Seat does not exist for this event" },
  SEAT_ALREADY_TAKEN: { status: 409, code: "seat_taken", message: "Seat is already reserved or sold" },
  RESERVATION_NOT_FOUND: { status: 404, code: "reservation_not_found", message: "Reservation not found" },
  RESERVATION_EXPIRED: { status: 410, code: "reservation_expired", message: "Reservation expired, seat returned to the pool" },
  PAYMENT_REQUIRED: {
    status: 409,
    code: "payment_required",
    message: "This reservation was made by an AI assistant and can only be paid through its paymentUrl",
  },
  WEBHOOK_NOT_FOUND: { status: 404, code: "webhook_not_found", message: "Webhook not found" },
};

export function describeServiceError(error: unknown): { status: number; code: string; message: string } | null {
  return error instanceof Error ? SERVICE_ERRORS[error.message] ?? null : null;
}

export function partnerServiceErrorResponse(error: unknown, context: string): NextResponse {
  const known = describeServiceError(error);
  if (known) return partnerError(known.status, known.code, known.message);
  console.error(`[partner-api] ${context}:`, error);
  return partnerError(500, "internal_error", "Internal server error");
}

/** Parses a JSON request body, or returns the partner-format 400 response. */
export async function readJsonBody(
  request: Request
): Promise<{ ok: true; body: unknown; raw: string } | { ok: false; response: NextResponse }> {
  const raw = await request.text();
  try {
    return { ok: true, body: JSON.parse(raw), raw };
  } catch {
    return { ok: false, response: partnerError(400, "invalid_json", "Request body must be valid JSON") };
  }
}
