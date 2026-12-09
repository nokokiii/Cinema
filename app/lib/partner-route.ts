// Etap V: shared wrapper for /api/partner/v1 route handlers - authentication, per-key rate
// limit, the background partner sweep, and the `{ error: { code, message } }` error format.
import { NextResponse } from "next/server";
import { authenticatePartner, Partner, partnerError, partnerServiceErrorResponse } from "./partner-auth";
import { schedulePartnerSweep } from "./partner-service";
import {
  beginIdempotentRequest,
  completeIdempotentRequest,
  hashRequest,
  isValidIdempotencyKey,
} from "./idempotency";

export async function withPartner(
  request: Request,
  context: string,
  handler: (partner: Partner) => Promise<NextResponse>
): Promise<NextResponse> {
  const auth = await authenticatePartner(request);
  if (!auth.ok) return auth.response;

  schedulePartnerSweep();
  try {
    return await handler(auth.partner);
  } catch (error) {
    return partnerServiceErrorResponse(error, context);
  }
}

/**
 * Runs `execute` under the request's optional Idempotency-Key (Stripe semantics). Without the
 * header it simply runs. `fingerprint` identifies the request (endpoint + parsed body).
 */
export async function withIdempotency(
  request: Request,
  partner: Partner,
  fingerprint: unknown,
  execute: () => Promise<NextResponse>
): Promise<NextResponse> {
  const key = request.headers.get("idempotency-key");
  if (key === null) return execute();
  if (!isValidIdempotencyKey(key)) {
    return partnerError(400, "validation_error", "Idempotency-Key must be 1-255 printable ASCII characters");
  }

  const scope = `${partner.id}:${key}`;
  const begin = await beginIdempotentRequest(scope, hashRequest(fingerprint));

  if (begin.kind === "replay") {
    return NextResponse.json(begin.body, { status: begin.status, headers: { "Idempotent-Replayed": "true" } });
  }
  if (begin.kind === "conflict") {
    return begin.code === "idempotency_key_in_use"
      ? partnerError(409, "idempotency_key_in_use", "A request with this Idempotency-Key is still being processed")
      : partnerError(
          422,
          "idempotency_key_reused",
          "This Idempotency-Key was already used with a different request"
        );
  }

  let response: NextResponse;
  try {
    response = await execute();
  } catch (error) {
    // Known service errors become stored 4xx responses; anything else is a 500 that frees the key.
    response = partnerServiceErrorResponse(error, "idempotent request");
  }

  const body = await response.clone().json().catch(() => null);
  await completeIdempotentRequest(scope, response.status, body);
  return response;
}
