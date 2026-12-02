// POST /api/partner/v1/reservations/:id/confirm - Etap V: partner-confirmed sale, no Stripe
// payment (settled monthly). Returns { code }; 410 once the reservation has expired.
import { NextResponse } from "next/server";
import { partnerError } from "@/app/lib/partner-auth";
import { withPartner } from "@/app/lib/partner-route";
import { confirmPartnerReservation } from "@/app/lib/partner-service";
import { isValidReservationId } from "@/app/lib/validation";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withPartner(request, "Failed to confirm reservation", async (partner) => {
    const { id } = await params;
    if (!isValidReservationId(id)) return partnerError(400, "validation_error", "Invalid reservation id format");
    return NextResponse.json(await confirmPartnerReservation(partner, id));
  });
}
