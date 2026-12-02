// GET /api/partner/v1/reservations/:id - Etap V: { status, expiresAt, code? } for the
// partner's own reservation; another partner's reservation is reported as not found.
import { NextResponse } from "next/server";
import { partnerError } from "@/app/lib/partner-auth";
import { withPartner } from "@/app/lib/partner-route";
import { getPartnerReservation } from "@/app/lib/partner-service";
import { isValidReservationId } from "@/app/lib/validation";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withPartner(request, "Failed to fetch reservation", async (partner) => {
    const { id } = await params;
    if (!isValidReservationId(id)) return partnerError(400, "validation_error", "Invalid reservation id format");
    return NextResponse.json(await getPartnerReservation(partner, id));
  });
}
