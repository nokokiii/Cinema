// POST /api/partner/v1/reservations/:id/confirm - the partner confirms the sale (Etap V).
// No Stripe: partners settle monthly. 200 { code }; idempotent; 410 once the hold expired.
import { NextResponse } from "next/server";
import { withPartner } from "@/app/lib/partner/http";
import { confirmPartnerReservation } from "@/app/lib/partner/service";

export const POST = withPartner<{ id: string }>(async ({ partnerId, params }) =>
  NextResponse.json(await confirmPartnerReservation(partnerId, params.id))
);
