// GET /api/partner/v1/events - same list as the public GET /api/events (Etap V)
import { NextResponse } from "next/server";
import { getCachedEvents } from "@/app/lib/cached-events";
import { withPartner } from "@/app/lib/partner/http";

export const GET = withPartner(async () => NextResponse.json(await getCachedEvents()));
