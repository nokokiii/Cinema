// POST /api/events/:id/waitlist - Joins the waitlist for a sold-out event
import { NextResponse } from "next/server";
import { joinWaitlist } from "@/app/lib/waitlist-service";
import { enforceRateLimit } from "@/app/lib/rate-limit";
import { isValidEventId, validateJoinWaitlistPayload } from "@/app/lib/validation";
import { apiError, serviceErrorResponse } from "@/app/lib/api-errors";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const limited = enforceRateLimit(request, "waitlist");
  if (limited) return limited;

  const { id } = await params;
  if (!isValidEventId(id)) {
    return apiError(400, "Invalid event id format");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "Request body must be valid JSON");
  }

  const validation = validateJoinWaitlistPayload(body);
  if (!validation.ok) {
    return apiError(400, validation.error);
  }

  try {
    const result = await joinWaitlist({ eventId: id, ...validation.value });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return serviceErrorResponse(error, "Failed to join waitlist");
  }
}
