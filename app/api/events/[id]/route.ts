// GET /api/events/:id - Returns event details, taken seats, and sold-out status
import { NextResponse } from "next/server";
import { getTakenSeats, isEventSoldOut } from "@/app/lib/events-service";
import { advanceWaitlistForEvent } from "@/app/lib/waitlist-service";
import { schedulePartnerSweep } from "@/app/lib/partner-service";
import { getCachedEventById } from "@/app/lib/cached-events";
import { enforceRateLimit } from "@/app/lib/rate-limit";
import { isValidEventId } from "@/app/lib/validation";
import { apiError, serviceErrorResponse } from "@/app/lib/api-errors";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const limited = enforceRateLimit(request, "events");
  if (limited) return limited;

  const { id } = await params;
  if (!isValidEventId(id)) {
    return apiError(400, "Invalid event id format");
  }

  try {
    const event = await getCachedEventById(id);
    if (!event) {
      return apiError(404, "Event not found");
    }

    // Etap IV: lazy, read-triggered seat-freed detection (see waitlist-service.ts) — this is
    // the page view a waiting customer (or anyone browsing) would naturally hit.
    await advanceWaitlistForEvent(id);
    // Etap V: also finalize expired partner reservations (-> reservation.expired webhooks).
    schedulePartnerSweep();

    const takenSeats = await getTakenSeats(id);
    const soldOut = isEventSoldOut(event, takenSeats);

    return NextResponse.json({
      event,
      takenSeats,
      soldOut,
    });
  } catch (error) {
    return serviceErrorResponse(error, "Failed to fetch event");
  }
}
