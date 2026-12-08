// Etap V: background upkeep for partner reservations and webhook deliveries.
//
// Expiry is lazy everywhere in this app (finalized when someone reads it), and Vercel's free
// cron runs once a day, so for partners to actually receive `reservation.expired` something
// has to look. Three triggers, all running after the response is sent:
//   1. every authenticated partner API / MCP request runs a throttled sweep (at most every 10 s
//      per instance) that finalizes overdue partner reservations and sends due deliveries;
//   2. creating a reservation whose hold is short enough (test mode: 2 min) keeps a watcher
//      alive until it expires, so the event goes out within seconds of expiresAt;
//   3. the daily cron runs the same sweep as a backstop.
import { finalizeExpiredPartnerReservations, getReservationDetails } from "../events-service";
import { advanceWaitlistForEvent } from "../waitlist-service";
import { runInBackground, sleep } from "../background";
import { dispatchPendingDeliveries, type DispatchSummary } from "./events";

const SWEEP_MIN_INTERVAL_MS = 10_000;
// Route maxDuration is 300 s; leave room for the delivery attempts after the wait.
export const EXPIRY_WATCH_MAX_MS = 240_000;

declare global {
  var _partnerMaintenanceAt: number | undefined;
}

export async function runPartnerMaintenance({ budgetMs = 0 }: { budgetMs?: number } = {}): Promise<{
  eventsWithFreedSeats: string[];
  deliveries: DispatchSummary;
}> {
  const eventsWithFreedSeats = await finalizeExpiredPartnerReservations();
  for (const eventId of eventsWithFreedSeats) {
    await advanceWaitlistForEvent(eventId);
  }
  const deliveries = await dispatchPendingDeliveries({ budgetMs });
  return { eventsWithFreedSeats, deliveries };
}

export function schedulePartnerMaintenance(now: number = Date.now()): void {
  if (now - (global._partnerMaintenanceAt ?? 0) < SWEEP_MIN_INTERVAL_MS) return;
  global._partnerMaintenanceAt = now;
  runInBackground("partner-maintenance", () => runPartnerMaintenance({ budgetMs: 15_000 }));
}

/** Trigger 2 above. No-op for long holds, which rely on the sweep instead. */
export function scheduleExpiryWatch(reservationId: string, eventId: string, expiresAt: string): void {
  if (process.env.NODE_ENV === "test") return;
  const delay = new Date(expiresAt).getTime() - Date.now() + 1_500;
  if (delay > EXPIRY_WATCH_MAX_MS) return;

  runInBackground("partner-expiry-watch", async () => {
    await sleep(Math.max(0, delay));
    // Reading finalizes it if still unpaid, which emits reservation.expired exactly once.
    await getReservationDetails(reservationId);
    await advanceWaitlistForEvent(eventId);
    await dispatchPendingDeliveries({ budgetMs: 40_000 });
  });
}
