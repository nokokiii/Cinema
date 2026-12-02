// GET /api/partner/v1/events/:id - Etap V: same body as public GET /api/events/:id
import { NextResponse } from "next/server";
import { partnerError } from "@/app/lib/partner-auth";
import { withPartner } from "@/app/lib/partner-route";
import { getEventDetail } from "@/app/lib/partner-service";
import { isValidEventId } from "@/app/lib/validation";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withPartner(request, "Failed to fetch event", async () => {
    const { id } = await params;
    if (!isValidEventId(id)) return partnerError(400, "validation_error", "Invalid event id format");
    return NextResponse.json(await getEventDetail(id));
  });
}
