// Resend signs its webhooks the same way Svix does (and the project brief says so
// explicitly): HMAC-SHA256 over "<svix-id>.<svix-timestamp>.<rawBody>", keyed by the
// base64-decoded bytes after the "whsec_" prefix, checked against one of the (possibly
// several, space-separated "v1,<sig>") values in svix-signature.
// https://resend.com/docs/webhooks/verify-webhooks-requests
// https://docs.svix.com/receiving/verifying-payloads/how-manual
import { createHmac, timingSafeEqual } from "crypto";

const TOLERANCE_SECONDS = 5 * 60;

export interface ResendWebhookHeaders {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
}

export interface VerifiedResendEvent {
  type: string;
  data: Record<string, unknown>;
}

export function verifyResendWebhook(
  rawBody: string,
  headers: ResendWebhookHeaders,
  secret: string
): VerifiedResendEvent | null {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return null;

  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) return null;
  if (Math.abs(Date.now() / 1000 - timestampSeconds) > TOLERANCE_SECONDS) return null;

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const signedContent = `${id}.${timestamp}.${rawBody}`;
  const expected = createHmac("sha256", key).update(signedContent).digest("base64");
  const expectedBuffer = Buffer.from(expected);

  const candidates = signature
    .split(" ")
    .map((part) => part.split(",")[1])
    .filter((value): value is string => Boolean(value));

  const matches = candidates.some((candidate) => {
    const candidateBuffer = Buffer.from(candidate);
    return candidateBuffer.length === expectedBuffer.length && timingSafeEqual(candidateBuffer, expectedBuffer);
  });
  if (!matches) return null;

  try {
    return JSON.parse(rawBody) as VerifiedResendEvent;
  } catch {
    return null;
  }
}
