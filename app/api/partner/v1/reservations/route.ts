// POST /api/partner/v1/reservations - Etap V: partner reserves one seat for its customer.
// Body { eventId, seatId, customerName, email } -> 201 { reservationId, expiresAt }.
// Optional Idempotency-Key header with Stripe semantics (see app/lib/idempotency.ts).
import { NextResponse } from "next/server";
import { partnerError, readJsonBody } from "@/app/lib/partner-auth";
import { withIdempotency, withPartner } from "@/app/lib/partner-route";
import { reserveSeat } from "@/app/lib/partner-service";
import { validatePartnerReservationPayload } from "@/app/lib/validation";

export async function POST(request: Request) {
  return withPartner(request, "Failed to create reservation", async (partner) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;

    return withIdempotency(request, partner, { endpoint: "POST /reservations", body: parsed.body }, async () => {
      const validation = validatePartnerReservationPayload(parsed.body);
      if (!validation.ok) return partnerError(400, "validation_error", validation.error);

      const result = await reserveSeat(partner, validation.value, "api");
      return NextResponse.json(result, { status: 201 });
    });
  });
}
