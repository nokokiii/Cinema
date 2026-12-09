// Etap IV: waitlist for sold-out events (Mongo, else in-memory — same fallback pattern used
// throughout this codebase). Seat-freed detection is read-triggered (called from the event
// and waitlist status routes), never cron-driven: Vercel's free-tier cron only runs once a
// day, far too coarse for a 2-15 minute reservation window, so a periodic job can only ever
// be a weak backstop here, not the primary mechanism (see app/api/cron/advance-waitlists).
import { randomUUID } from "crypto";
import type { Db } from "mongodb";
import { getDb } from "./mongodb";
import {
  createReservation,
  finalizeExpiredReservationsForEvent,
  forceExpireReservationNow,
  getEventById,
  getTakenSeats,
  isEventSoldOut,
} from "./events-service";
import { sendWaitlistOfferEmail } from "./email";
import {
  EventDocument,
  JoinWaitlistResponse,
  WaitlistEntryDocument,
  WaitlistInternalStatus,
  WaitlistPublicStatus,
  WaitlistStatusResponse,
} from "./types";

const STATUS_TO_PUBLIC: Record<WaitlistInternalStatus, WaitlistPublicStatus> = {
  WAITING: "waiting",
  OFFERED: "offered",
  DONE: "done",
  MISSED: "missed",
  LEFT: "left",
};

declare global {
  var _waitlistMemoryStore: WaitlistEntryDocument[] | undefined;
  var _waitlistSequenceCounters: Map<string, number> | undefined;
}

function getMemoryWaitlist(): WaitlistEntryDocument[] {
  if (!global._waitlistMemoryStore) global._waitlistMemoryStore = [];
  return global._waitlistMemoryStore;
}

function getSequenceCounters(): Map<string, number> {
  if (!global._waitlistSequenceCounters) global._waitlistSequenceCounters = new Map();
  return global._waitlistSequenceCounters;
}

/** Atomically assigns the next signup sequence number for an event's queue. */
async function nextSequence(db: Db | null, eventId: string): Promise<number> {
  if (db) {
    const result = await db
      .collection<{ _id: string; value: number }>("waitlistCounters")
      .findOneAndUpdate({ _id: eventId }, { $inc: { value: 1 } }, { upsert: true, returnDocument: "after" });
    return result!.value;
  }
  const counters = getSequenceCounters();
  const next = (counters.get(eventId) ?? 0) + 1;
  counters.set(eventId, next);
  return next;
}

async function findEntry(db: Db | null, waitlistId: string): Promise<WaitlistEntryDocument | null> {
  if (db) {
    return db.collection<WaitlistEntryDocument>("waitlistEntries").findOne({ _id: waitlistId });
  }
  return getMemoryWaitlist().find((e) => e._id === waitlistId) ?? null;
}

async function updateEntry(
  db: Db | null,
  entry: WaitlistEntryDocument,
  patch: Partial<WaitlistEntryDocument>
): Promise<void> {
  Object.assign(entry, patch);
  if (db) {
    await db.collection<WaitlistEntryDocument>("waitlistEntries").updateOne({ _id: entry._id }, { $set: patch });
  }
  // In-memory: `entry` is already the shared store object, so Object.assign above is enough.
}

/** Position among still-WAITING entries, 1-based; 0 once no longer waiting. */
async function computePosition(db: Db | null, entry: WaitlistEntryDocument): Promise<number> {
  if (entry.status !== "WAITING") return 0;

  if (db) {
    const aheadCount = await db.collection<WaitlistEntryDocument>("waitlistEntries").countDocuments({
      eventId: entry.eventId,
      status: "WAITING",
      sequence: { $lt: entry.sequence },
    });
    return aheadCount + 1;
  }

  const ahead = getMemoryWaitlist().filter(
    (e) => e.eventId === entry.eventId && e.status === "WAITING" && e.sequence < entry.sequence
  );
  return ahead.length + 1;
}

export async function joinWaitlist(input: {
  eventId: string;
  email: string;
  customerName: string;
}): Promise<JoinWaitlistResponse> {
  const event = await getEventById(input.eventId);
  if (!event) throw new Error("EVENT_NOT_FOUND");

  const takenSeats = await getTakenSeats(input.eventId);
  if (!isEventSoldOut(event, takenSeats)) {
    throw new Error("EVENT_NOT_SOLD_OUT");
  }

  const db = await getDb();
  const sequence = await nextSequence(db, input.eventId);

  const entry: WaitlistEntryDocument = {
    _id: randomUUID(),
    eventId: input.eventId,
    email: input.email.trim().toLowerCase(),
    customerName: input.customerName.trim(),
    status: "WAITING",
    sequence,
    createdAt: new Date(),
  };

  if (db) {
    await db.collection<WaitlistEntryDocument>("waitlistEntries").insertOne(entry);
  } else {
    getMemoryWaitlist().push(entry);
  }

  const position = await computePosition(db, entry);
  return { waitlistId: entry._id, position };
}

function toStatusResponse(position: number, entry: WaitlistEntryDocument): WaitlistStatusResponse {
  return {
    status: STATUS_TO_PUBLIC[entry.status],
    position,
    ...(entry.reservationId ? { reservationId: entry.reservationId } : {}),
    ...(entry.offerExpiresAt ? { offerExpiresAt: new Date(entry.offerExpiresAt).toISOString() } : {}),
  };
}

/**
 * Reads a waitlist entry's current status. As a side effect, drives the queue forward for
 * its event first — a waiting customer polling their own status is exactly the read that
 * should surface a seat freeing up, same lazy-pull philosophy as reservation expiry.
 */
export async function getWaitlistStatus(waitlistId: string): Promise<WaitlistStatusResponse | null> {
  const db = await getDb();
  const entry = await findEntry(db, waitlistId);
  if (!entry) return null;

  await advanceWaitlistForEvent(entry.eventId);

  const fresh = (await findEntry(db, waitlistId)) ?? entry;
  const position = await computePosition(db, fresh);
  return toStatusResponse(position, fresh);
}

export async function leaveWaitlist(waitlistId: string): Promise<void> {
  const db = await getDb();
  const entry = await findEntry(db, waitlistId);
  if (!entry) throw new Error("WAITLIST_ENTRY_NOT_FOUND");

  if (entry.status === "DONE" || entry.status === "LEFT" || entry.status === "MISSED") return;

  const hadOffer = entry.status === "OFFERED";
  await updateEntry(db, entry, { status: "LEFT" });

  if (hadOffer && entry.reservationId) {
    await forceExpireReservationNow(entry.reservationId);
    await advanceWaitlistForEvent(entry.eventId);
  }
}

/**
 * Atomically claims (pops) the earliest still-WAITING entry for an event, flipping it to
 * OFFERED in the same operation it's selected — concurrent callers can never claim the same
 * entry twice, and each gets a different one if more than one is waiting.
 */
async function claimNextWaitingEntry(db: Db | null, eventId: string): Promise<WaitlistEntryDocument | null> {
  if (db) {
    const claimed = await db.collection<WaitlistEntryDocument>("waitlistEntries").findOneAndUpdate(
      { eventId, status: "WAITING" },
      { $set: { status: "OFFERED" } },
      { sort: { sequence: 1 }, returnDocument: "after" }
    );
    return claimed;
  }

  // In-memory: synchronous filter+sort+mark in one turn (no await above), so a concurrent
  // call racing through the same shared array can only ever see it fully claimed or not.
  const candidates = getMemoryWaitlist()
    .filter((e) => e.eventId === eventId && e.status === "WAITING")
    .sort((a, b) => a.sequence - b.sequence);
  const next = candidates[0];
  if (!next) return null;
  next.status = "OFFERED";
  return next;
}

async function revertEntryToWaiting(db: Db | null, entryId: string): Promise<void> {
  if (db) {
    await db
      .collection<WaitlistEntryDocument>("waitlistEntries")
      .updateOne({ _id: entryId, status: "OFFERED" }, { $set: { status: "WAITING" } });
    return;
  }
  const entry = getMemoryWaitlist().find((e) => e._id === entryId);
  if (entry && entry.status === "OFFERED") entry.status = "WAITING";
}

async function markMissedByReservationId(db: Db | null, reservationId: string): Promise<void> {
  if (db) {
    await db
      .collection<WaitlistEntryDocument>("waitlistEntries")
      .updateOne({ reservationId, status: "OFFERED" }, { $set: { status: "MISSED" } });
    return;
  }
  const entry = getMemoryWaitlist().find((e) => e.reservationId === reservationId && e.status === "OFFERED");
  if (entry) entry.status = "MISSED";
}

/**
 * Called once a reservation is actually paid. Also accepts MISSED: an offer can be marked
 * missed on its offerExpiresAt while the customer's payment, completed just in time, is
 * still on its way through the Stripe webhook - a paid seat always wins.
 */
export async function markWaitlistEntryDoneByReservationId(reservationId: string): Promise<void> {
  const db = await getDb();
  if (db) {
    await db
      .collection<WaitlistEntryDocument>("waitlistEntries")
      .updateOne({ reservationId, status: { $in: ["OFFERED", "MISSED"] } }, { $set: { status: "DONE" } });
    return;
  }
  const entry = getMemoryWaitlist().find(
    (e) => e.reservationId === reservationId && (e.status === "OFFERED" || e.status === "MISSED")
  );
  if (entry) entry.status = "DONE";
}

/**
 * Marks offers whose deadline passed as MISSED even when their reservation was finalized by
 * some other reader (e.g. the reservation status page or the Etap V partner expiry sweep),
 * which advanceWaitlistForEvent's own finalize call would then never report as freed.
 */
async function markLapsedOffersMissed(db: Db | null, eventId: string, now: Date): Promise<void> {
  if (db) {
    await db
      .collection<WaitlistEntryDocument>("waitlistEntries")
      .updateMany({ eventId, status: "OFFERED", offerExpiresAt: { $lte: now } }, { $set: { status: "MISSED" } });
    return;
  }
  for (const entry of getMemoryWaitlist()) {
    if (
      entry.eventId === eventId &&
      entry.status === "OFFERED" &&
      entry.offerExpiresAt &&
      new Date(entry.offerExpiresAt) <= now
    ) {
      entry.status = "MISSED";
    }
  }
}

async function hasWaitingEntries(db: Db | null, eventId: string): Promise<boolean> {
  if (db) {
    return (await db.collection<WaitlistEntryDocument>("waitlistEntries").countDocuments({ eventId, status: "WAITING" }, { limit: 1 })) > 0;
  }
  return getMemoryWaitlist().some((e) => e.eventId === eventId && e.status === "WAITING");
}

/**
 * Resend's bounce webhook calls this: the notification email for an OFFERED seat will never
 * arrive, so there's no point making the seat wait out its full TTL — expire it immediately
 * and hand the seat to the next person right away ("kolejka idzie dalej").
 */
export async function handleBouncedOfferEmail(email: string): Promise<void> {
  const db = await getDb();
  const normalized = email.trim().toLowerCase();

  const offered = db
    ? await db
        .collection<WaitlistEntryDocument>("waitlistEntries")
        .find({ email: normalized, status: "OFFERED" })
        .toArray()
    : getMemoryWaitlist().filter((e) => e.email === normalized && e.status === "OFFERED");

  for (const entry of offered) {
    if (entry.reservationId) {
      await forceExpireReservationNow(entry.reservationId);
    }
    await markMissedByReservationId(db, entry.reservationId ?? "");
    await advanceWaitlistForEvent(entry.eventId);
  }
}

/**
 * The one hook Etap IV adds to "a seat just became available": finalizes any newly-expired
 * reservations for the event, marks any waitlist offer that expired unpaid as MISSED, and
 * offers every currently free seat to the next WAITING entries in order. Called from routes
 * a waiting customer (or anyone browsing the event) would naturally hit — see the module
 * comment.
 *
 * Etap V: it offers any genuinely free seat, not only the ones its own finalize call freed.
 * Partner reservations are also finalized by the partner expiry sweep, and a seat freed
 * there must still reach the queue instead of sitting free while people wait.
 */
export async function advanceWaitlistForEvent(eventId: string): Promise<void> {
  const freed = await finalizeExpiredReservationsForEvent(eventId);

  const db = await getDb();
  for (const { reservationId } of freed) {
    await markMissedByReservationId(db, reservationId);
  }
  await markLapsedOffersMissed(db, eventId, new Date());

  if (!(await hasWaitingEntries(db, eventId))) return; // nobody waiting; free seats just stay free

  const event = await getEventById(eventId);
  if (!event) return;

  const taken = new Set(await getTakenSeats(eventId));
  const freeSeats = event.seats.filter((seat) => !taken.has(seat));

  let next = 0;
  while (next < freeSeats.length) {
    const entry = await claimNextWaitingEntry(db, event._id);
    if (!entry) return;

    let offered = false;
    while (!offered && next < freeSeats.length) {
      offered = await offerSeatToEntry(db, event, entry, freeSeats[next]);
      next++;
    }
    if (!offered) {
      // Every remaining free seat was grabbed directly in the meantime; give this person
      // their turn back instead of losing it.
      await revertEntryToWaiting(db, entry._id);
      return;
    }
  }
}

/** Returns false (entry left OFFERED for the caller to retry or revert) if the seat was taken meanwhile. */
async function offerSeatToEntry(
  db: Db | null,
  event: EventDocument,
  entry: WaitlistEntryDocument,
  seatId: string
): Promise<boolean> {
  try {
    const reservation = await createReservation({
      eventId: event._id,
      seatIds: [seatId],
      customerName: entry.customerName,
      email: entry.email,
    });
    await updateEntry(db, entry, {
      reservationId: reservation.reservationId,
      offerExpiresAt: new Date(reservation.expiresAt),
    });
    await sendWaitlistOfferEmail({ entry, event, seatId, reservation });
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === "SEAT_ALREADY_TAKEN") {
      // Someone grabbed this seat directly between the free-seat check and now.
      return false;
    }
    await revertEntryToWaiting(db, entry._id);
    throw error;
  }
}
