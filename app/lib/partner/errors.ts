// Etap V: partner API error convention - every 4xx/5xx body is `{ error: { code, message } }`.
// Codes are stable, machine-readable identifiers a partner can branch on; messages are for humans.
import { NextResponse } from "next/server";

export type PartnerErrorCode =
  | "unauthorized"
  | "rate_limited"
  | "validation_error"
  | "event_not_found"
  | "seat_invalid"
  | "seat_taken"
  | "reservation_not_found"
  | "reservation_expired"
  | "payment_required"
  | "idempotency_key_reused"
  | "idempotency_key_in_use"
  | "webhook_not_found"
  | "webhook_limit_reached"
  | "not_found"
  | "internal_error";

export class PartnerError extends Error {
  constructor(
    readonly status: number,
    readonly code: PartnerErrorCode,
    message: string
  ) {
    super(message);
    this.name = "PartnerError";
  }
}

export interface PartnerErrorBody {
  error: { code: PartnerErrorCode; message: string };
}

export function partnerErrorBody(code: PartnerErrorCode, message: string): PartnerErrorBody {
  return { error: { code, message } };
}

export function partnerErrorResponse(
  status: number,
  code: PartnerErrorCode,
  message: string,
  headers?: HeadersInit
): NextResponse {
  return NextResponse.json(partnerErrorBody(code, message), { status, headers });
}

// The shared booking core (events-service) throws bare string codes; this is the one place
// that translates them into the partner contract.
const SERVICE_ERRORS: Record<string, PartnerError> = {
  EVENT_NOT_FOUND: new PartnerError(404, "event_not_found", "Event not found"),
  SEAT_INVALID: new PartnerError(400, "seat_invalid", "Seat does not exist for this event"),
  SEAT_ALREADY_TAKEN: new PartnerError(409, "seat_taken", "Seat is already reserved or sold"),
  RESERVATION_NOT_FOUND: new PartnerError(404, "reservation_not_found", "Reservation not found"),
  RESERVATION_EXPIRED: new PartnerError(
    410,
    "reservation_expired",
    "Reservation expired, the seat went back to the pool"
  ),
};

/** Converts anything thrown inside a partner operation into a PartnerError (5xx if unknown). */
export function toPartnerError(error: unknown): PartnerError {
  if (error instanceof PartnerError) return error;
  const known = error instanceof Error ? SERVICE_ERRORS[error.message] : undefined;
  if (known) return known;
  console.error("[partner] Unexpected error:", error);
  return new PartnerError(500, "internal_error", "Internal server error");
}
