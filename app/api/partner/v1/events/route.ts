// GET /api/partner/v1/events - Etap V: same body as public GET /api/events, behind a partner key
import { NextResponse } from "next/server";
import { withPartner } from "@/app/lib/partner-route";
import { listEvents } from "@/app/lib/partner-service";

export async function GET(request: Request) {
  return withPartner(request, "Failed to fetch events", async () => NextResponse.json(await listEvents()));
}
