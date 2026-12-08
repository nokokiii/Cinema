// Etap V: shared pipeline for every /api/partner/v1 route: API key -> rate limit -> handler,
// with errors in the `{ error: { code, message } }` convention and X-RateLimit-* headers on
// every authenticated response. A request with a bad key is rejected before the rate limit,
// so it never consumes a partner's quota.
import { NextResponse } from "next/server";
import { authenticatePartner } from "./auth";
import { PartnerError, partnerErrorResponse, toPartnerError } from "./errors";
import { consumePartnerRateLimit, rateLimitHeaders } from "./rate-limit";
import { schedulePartnerMaintenance } from "./maintenance";

export interface PartnerRequestContext<P> {
  request: Request;
  partnerId: string;
  params: P;
}

export function unauthorizedResponse(): NextResponse {
  return partnerErrorResponse(401, "unauthorized", "Missing or invalid API key (Authorization: Bearer <key>)", {
    "WWW-Authenticate": 'Bearer realm="partner-api"',
  });
}

export function rateLimitedResponse(headers: Record<string, string>): NextResponse {
  return partnerErrorResponse(429, "rate_limited", "Rate limit exceeded: 60 requests per minute per API key", headers);
}

/** Authenticates and rate-limits; returns the partner or the response to send instead. */
export async function admitPartner(
  request: Request
): Promise<{ partnerId: string; headers: Record<string, string> } | { response: NextResponse }> {
  const identity = authenticatePartner(request);
  if (!identity) return { response: unauthorizedResponse() };

  const limit = await consumePartnerRateLimit(identity.partnerId);
  const headers = rateLimitHeaders(limit);
  if (!limit.allowed) return { response: rateLimitedResponse(headers) };

  schedulePartnerMaintenance();
  return { partnerId: identity.partnerId, headers };
}

export function withPartner<P = Record<string, never>>(
  handler: (ctx: PartnerRequestContext<P>) => Promise<Response>
) {
  return async (request: Request, context: { params: Promise<P> }): Promise<Response> => {
    const admitted = await admitPartner(request);
    if ("response" in admitted) return admitted.response;

    let response: Response;
    try {
      const params = (context?.params ? await context.params : {}) as P;
      response = await handler({ request, partnerId: admitted.partnerId, params });
    } catch (error) {
      const partnerError = toPartnerError(error);
      response = partnerErrorResponse(partnerError.status, partnerError.code, partnerError.message);
    }
    for (const [name, value] of Object.entries(admitted.headers)) response.headers.set(name, value);
    return response;
  };
}

const MAX_BODY_BYTES = 16 * 1024;

export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new PartnerError(400, "validation_error", "Request body too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new PartnerError(400, "validation_error", "Request body must be valid JSON");
  }
}
