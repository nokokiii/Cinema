// POST /api/partner/v1/reservations - reserve one seat for the partner's customer (Etap V).
// Body { eventId, seatId, customerName, email } -> 201 { reservationId, expiresAt }.
// Optional Idempotency-Key header: retries with the same key return the original response.
import { NextResponse } from "next/server";
import { runIdempotent } from "@/app/lib/partner/idempotency";
import { toPartnerError } from "@/app/lib/partner/errors";
import { readJsonBody, withPartner } from "@/app/lib/partner/http";
import { createPartnerReservation, parsePartnerReservationInput } from "@/app/lib/partner/service";

// Short (test-mode) holds keep a watcher alive until they expire, so reservation.expired is
// sent on time - see app/lib/partner/maintenance.ts.
export const maxDuration = 300;

export const POST = withPartner(async ({ request, partnerId }) => {
  const body = await readJsonBody(request);
  const create = async () => {
    try {
      const input = parsePartnerReservationInput(body);
      return { status: 201, body: await createPartnerReservation(partnerId, "api", input) };
    } catch (error) {
      throw toPartnerError(error);
    }
  };

  const key = request.headers.get("idempotency-key");
  if (key === null) {
    const result = await create();
    return NextResponse.json(result.body, { status: result.status });
  }

  const outcome = await runIdempotent(partnerId, key, body, create);
  return NextResponse.json(outcome.body, {
    status: outcome.status,
    headers: outcome.replayed ? { "Idempotent-Replayed": "true" } : undefined,
  });
});
