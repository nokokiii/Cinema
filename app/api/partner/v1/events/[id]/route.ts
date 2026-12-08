// GET /api/partner/v1/events/:id - same body as the public GET /api/events/:id (Etap V)
import { NextResponse } from "next/server";
import { getCachedEventById } from "@/app/lib/cached-events";
import { buildEventDetail } from "@/app/lib/event-detail";
import { isValidEventId } from "@/app/lib/validation";
import { PartnerError } from "@/app/lib/partner/errors";
import { withPartner } from "@/app/lib/partner/http";

export const GET = withPartner<{ id: string }>(async ({ params }) => {
  if (!isValidEventId(params.id)) throw new PartnerError(400, "validation_error", "Invalid event id format");
  const event = await getCachedEventById(params.id);
  if (!event) throw new PartnerError(404, "event_not_found", "Event not found");
  return NextResponse.json(await buildEventDetail(event));
});
