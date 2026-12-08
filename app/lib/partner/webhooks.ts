// Etap V: partner webhook endpoints (POST/DELETE /api/partner/v1/webhooks).
//
// The URL is fetched by our server, so it's an SSRF vector: in production only https is
// accepted, URLs with credentials are rejected, and the host must not resolve to a loopback,
// private, link-local (incl. cloud metadata 169.254.169.254), CGNAT or otherwise reserved
// address. The same check is repeated right before every delivery, because DNS can change
// after registration. Outside production http and local addresses are allowed so a receiver
// on localhost can be used for development.
import { randomBytes } from "crypto";
import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";
import { getDb } from "../mongodb";
import { PartnerError } from "./errors";

export const MAX_ACTIVE_WEBHOOKS_PER_PARTNER = 10;
const MAX_URL_LENGTH = 2048;

export interface PartnerWebhookDocument {
  _id: string;
  partnerId: string;
  url: string;
  secret: string;
  active: boolean;
  createdAt: Date;
  deactivatedAt?: Date;
}

declare global {
  var _partnerWebhookStore: PartnerWebhookDocument[] | undefined;
}

export function getWebhookMemoryStore(): PartnerWebhookDocument[] {
  if (!global._partnerWebhookStore) global._partnerWebhookStore = [];
  return global._partnerWebhookStore;
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) is never a legitimate public webhook target. Handled here
  // rather than as a BlockList subnet: BlockList applies IPv6 rules to IPv4 addresses as mapped
  // ones, so a ::ffff:0:0/96 rule would block every IPv4 address.
  if (family === 6) return !address.toLowerCase().startsWith("::ffff:") && !blocked.check(address, "ipv6");
  return false;
}

function strictMode(): boolean {
  return process.env.NODE_ENV === "production";
}

/** Throws validation_error unless `raw` is a URL we're willing to POST events to. */
export async function assertDeliverableUrl(raw: string): Promise<URL> {
  const invalid = (message: string) => new PartnerError(400, "validation_error", message);

  if (raw.length > MAX_URL_LENGTH) throw invalid(`url must be at most ${MAX_URL_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid("url must be an absolute URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") throw invalid("url must use https");
  if (url.username || url.password) throw invalid("url must not contain credentials");
  if (!strictMode()) return url;

  if (url.protocol !== "https:") throw invalid("url must use https");

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw invalid("url must point to a public host");
  }

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
    } catch {
      throw invalid("url host could not be resolved");
    }
  }
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw invalid("url must point to a public host");
  }
  return url;
}

function newWebhookId(): string {
  return `wh_${randomBytes(12).toString("hex")}`;
}

function newSecret(): string {
  return `whsec_${randomBytes(32).toString("hex")}`;
}

export async function registerWebhook(
  partnerId: string,
  rawUrl: string
): Promise<{ webhookId: string; secret: string }> {
  const url = await assertDeliverableUrl(rawUrl);
  const doc: PartnerWebhookDocument = {
    _id: newWebhookId(),
    partnerId,
    url: url.toString(),
    secret: newSecret(),
    active: true,
    createdAt: new Date(),
  };

  const limitReached = () =>
    new PartnerError(
      409,
      "webhook_limit_reached",
      `At most ${MAX_ACTIVE_WEBHOOKS_PER_PARTNER} active webhooks per partner; delete one first`
    );

  const db = await getDb();
  if (db) {
    const collection = db.collection<PartnerWebhookDocument>("partnerWebhooks");
    const active = await collection.countDocuments({ partnerId, active: true });
    if (active >= MAX_ACTIVE_WEBHOOKS_PER_PARTNER) throw limitReached();
    await collection.insertOne(doc);
  } else {
    const store = getWebhookMemoryStore();
    if (store.filter((w) => w.partnerId === partnerId && w.active).length >= MAX_ACTIVE_WEBHOOKS_PER_PARTNER) {
      throw limitReached();
    }
    store.push(doc);
  }

  return { webhookId: doc._id, secret: doc.secret };
}

/**
 * Disables a webhook. Idempotent: disabling an already disabled webhook succeeds again. A
 * webhook of another partner is indistinguishable from a missing one (404), so ids can't be probed.
 */
export async function deactivateWebhook(
  partnerId: string,
  webhookId: string
): Promise<{ webhookId: string; active: false }> {
  const notFound = new PartnerError(404, "webhook_not_found", "Webhook not found");
  const db = await getDb();

  if (db) {
    const collection = db.collection<PartnerWebhookDocument>("partnerWebhooks");
    const existing = await collection.findOne({ _id: webhookId, partnerId });
    if (!existing) throw notFound;
    if (existing.active) {
      await collection.updateOne(
        { _id: webhookId, partnerId, active: true },
        { $set: { active: false, deactivatedAt: new Date() } }
      );
    }
  } else {
    const existing = getWebhookMemoryStore().find((w) => w._id === webhookId && w.partnerId === partnerId);
    if (!existing) throw notFound;
    if (existing.active) {
      existing.active = false;
      existing.deactivatedAt = new Date();
    }
  }

  return { webhookId, active: false };
}

export async function getActiveWebhooks(partnerId: string): Promise<PartnerWebhookDocument[]> {
  const db = await getDb();
  if (db) {
    return db.collection<PartnerWebhookDocument>("partnerWebhooks").find({ partnerId, active: true }).toArray();
  }
  return getWebhookMemoryStore().filter((w) => w.partnerId === partnerId && w.active);
}

export async function getWebhook(webhookId: string): Promise<PartnerWebhookDocument | null> {
  const db = await getDb();
  if (db) return db.collection<PartnerWebhookDocument>("partnerWebhooks").findOne({ _id: webhookId });
  return getWebhookMemoryStore().find((w) => w._id === webhookId) ?? null;
}
