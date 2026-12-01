// GET /api/waitlist/:id - Current status/position; DELETE /api/waitlist/:id - leave the list
import { NextResponse } from "next/server";
import { getWaitlistStatus, leaveWaitlist } from "@/app/lib/waitlist-service";
import { enforceRateLimit } from "@/app/lib/rate-limit";
import { isValidWaitlistId } from "@/app/lib/validation";
import { apiError, serviceErrorResponse } from "@/app/lib/api-errors";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const limited = enforceRateLimit(request, "waitlist");
  if (limited) return limited;

  const { id } = await params;
  if (!isValidWaitlistId(id)) {
    return apiError(400, "Invalid waitlist id format");
  }

  try {
    const status = await getWaitlistStatus(id);
    if (!status) {
      return apiError(404, "Waitlist entry not found");
    }
    return NextResponse.json(status);
  } catch (error) {
    return serviceErrorResponse(error, "Failed to fetch waitlist status");
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const limited = enforceRateLimit(request, "waitlist");
  if (limited) return limited;

  const { id } = await params;
  if (!isValidWaitlistId(id)) {
    return apiError(400, "Invalid waitlist id format");
  }

  try {
    await leaveWaitlist(id);
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return serviceErrorResponse(error, "Failed to leave waitlist");
  }
}
