// One definition of "event detail" (event + taken seats + soldOut) shared by the public
// GET /api/events/:id, the Etap V partner API and the MCP get_seats tool, so all three agree.
import { getTakenSeats, isEventSoldOut } from "./events-service";
import { advanceWaitlistForEvent } from "./waitlist-service";
import type { EventDetailResponse, EventDocument } from "./types";

export async function buildEventDetail(event: EventDocument): Promise<EventDetailResponse> {
  // Etap IV: lazy, read-triggered seat-freed detection (see waitlist-service.ts).
  await advanceWaitlistForEvent(event._id);
  const takenSeats = await getTakenSeats(event._id);
  return { event, takenSeats, soldOut: isEventSoldOut(event, takenSeats) };
}
