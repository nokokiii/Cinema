// GET /api/partner/v1/reservations/:id - { status: held|paid|expired, expiresAt, code? } (Etap V).
// Only the partner's own reservations; anything else is 404 reservation_not_found.
import { NextResponse } from "next/server";
import { withPartner } from "@/app/lib/partner/http";
import { getPartnerReservation } from "@/app/lib/partner/service";

export const GET = withPartner<{ id: string }>(async ({ partnerId, params }) =>
  NextResponse.json(await getPartnerReservation(partnerId, params.id))
);
