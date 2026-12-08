// GET /api/cron/advance-waitlists - Etap IV safety net, NOT the primary mechanism.
// The real seat-freed detection is read-triggered (see waitlist-service.ts's module
// comment): every GET /api/events/:id and GET /api/waitlist/:id already calls
// advanceWaitlistForEvent. This exists only to catch an event nobody happens to view again
// after its last seat frees up — and on Vercel's free tier, cron can only run once a day,
// so it's a weak backstop by construction, not something the feature depends on.
import { NextResponse } from "next/server";
import { getAllEvents } from "@/app/lib/events-service";
import { advanceWaitlistForEvent } from "@/app/lib/waitlist-service";
import { runPartnerMaintenance } from "@/app/lib/partner/maintenance";

// Etap V: the same daily run also backstops partner expiry events and webhook retries.
export const maxDuration = 120;

export async function GET(request: Request) {
  const expectedSecret = process.env.CRON_SECRET;
  if (expectedSecret) {
    const auth = request.headers.get("authorization");
    if (auth !== `Bearer ${expectedSecret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const events = await getAllEvents();
  for (const event of events) {
    await advanceWaitlistForEvent(event._id);
  }

  const partner = await runPartnerMaintenance({ budgetMs: 60_000 });

  return NextResponse.json({ ok: true, eventsChecked: events.length, partner });
}
