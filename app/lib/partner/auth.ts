// Etap V: partner API keys. Keys come from the PARTNER_API_KEYS env var
// ("partner-a=pk_...,partner-b=pk_...") and are never stored in the repo or logged. Outside
// production two fixed local keys are accepted so the API can be exercised without setup;
// they are never valid on a production build (Vercel preview and production both run with
// NODE_ENV=production).
import { createHash, timingSafeEqual } from "crypto";

export interface PartnerIdentity {
  partnerId: string;
}

interface KeyEntry {
  partnerId: string;
  digest: Buffer;
}

export const LOCAL_DEV_PARTNER_KEYS: Readonly<Record<string, string>> = {
  "partner-a": "pk_local_partner_a_dev_only",
  "partner-b": "pk_local_partner_b_dev_only",
};

const PARTNER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

let cached: { source: string | undefined; entries: KeyEntry[] } | undefined;

function parseKeys(source: string | undefined): KeyEntry[] {
  const entries: KeyEntry[] = [];

  for (const pair of (source ?? "").split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf("=");
    const partnerId = trimmed.slice(0, separator).trim();
    const key = trimmed.slice(separator + 1).trim();
    if (separator <= 0 || !PARTNER_ID_PATTERN.test(partnerId) || key.length < 16) {
      // Deliberately does not echo the entry: it may contain a key.
      console.warn("[partner-auth] Ignoring a malformed PARTNER_API_KEYS entry");
      continue;
    }
    entries.push({ partnerId, digest: digest(key) });
  }

  if (entries.length === 0 && process.env.NODE_ENV !== "production") {
    for (const [partnerId, key] of Object.entries(LOCAL_DEV_PARTNER_KEYS)) {
      entries.push({ partnerId, digest: digest(key) });
    }
  }

  return entries;
}

function getKeyEntries(): KeyEntry[] {
  const source = process.env.PARTNER_API_KEYS;
  if (!cached || cached.source !== source) {
    cached = { source, entries: parseKeys(source) };
  }
  return cached.entries;
}

/** Extracts the token from `Authorization: Bearer <key>`; null when absent or malformed. */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

/**
 * Resolves an API key to its partner. Compares fixed-length SHA-256 digests in constant time
 * and checks every configured key, so timing reveals neither key contents nor which one matched.
 */
export function resolvePartnerKey(key: string | null): PartnerIdentity | null {
  if (!key || key.length > 256) return null;
  const candidate = digest(key);
  let match: string | null = null;
  for (const entry of getKeyEntries()) {
    if (timingSafeEqual(candidate, entry.digest) && match === null) match = entry.partnerId;
  }
  return match ? { partnerId: match } : null;
}

export function authenticatePartner(request: Request): PartnerIdentity | null {
  return resolvePartnerKey(extractBearerToken(request));
}
