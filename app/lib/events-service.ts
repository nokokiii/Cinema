// Cinema booking service supporting MongoDB with resilient in-memory fallback
import { randomBytes, randomUUID } from "crypto";
import type { Db } from "mongodb";
import { getDb } from "./mongodb";
import { MAX_SEATS_PER_RESERVATION } from "./seats";
import { getStripeConfig } from "./stripe";
import { getLoyaltyProvider, pointsEarnedForCardAmount } from "./loyalty";
import { notifyPartnerOfTransition } from "./partner-webhooks";
import {
  CreateReservationResponse,
  EventDocument,
  ReservationChannel,
  ReservationDocument,
  SeatLockDocument,
} from "./types";

/**
 * Generates an 8x10 cinema seat layout (Rows A to H, Seats 1 to 10).
 * Total: 80 seats (e.g. A1, A2, ..., H10).
 */
export function generateCinemaSeats(): string[] {
  const rows = ["A", "B", "C", "D", "E", "F", "G", "H"];
  const seats: string[] = [];
  for (const row of rows) {
    for (let num = 1; num <= 10; num++) {
      seats.push(`${row}${num}`);
    }
  }
  return seats;
}

/**
 * Default sample screening events matching project requirements:
 * 3 screenings across 2 cinema halls with 8x10 seats each.
 */
export const INITIAL_EVENTS: EventDocument[] = [
  {
    _id: "seans-2026-11-21-1800",
    title: "Kosmiczna podróż",
    startsAt: "2026-11-21T18:00:00.000Z",
    hall: "Sala 1",
    seats: generateCinemaSeats(),
    description: "Epicka podróż przez czasoprzestrzeń w poszukiwaniu nowego domu dla ludzkości.",
    durationMinutes: 169,
    genre: "Sci-Fi / Przygodowy",
    priceMinor: 3200,
  },
  {
    _id: "seans-2026-11-21-2030",
    title: "Diuna: Część Druga",
    startsAt: "2026-11-21T20:30:00.000Z",
    hall: "Sala 2",
    seats: generateCinemaSeats(),
    description: "Paul Atryda jednoczy siły z Chani i Fremenami, aby dokonać zemsty na spiskowcach.",
    durationMinutes: 166,
    genre: "Sci-Fi / Akcja",
    priceMinor: 3200,
  },
  {
    _id: "seans-2026-11-22-1915",
    title: "Oppenheimer",
    startsAt: "2026-11-22T19:15:00.000Z",
    hall: "Sala 1",
    seats: generateCinemaSeats(),
    description: "Historia amerykańskiego fizyka J. Roberta Oppenheimera i prac nad bombą atomową.",
    durationMinutes: 180,
    genre: "Biograficzny / Dramat",
    priceMinor: 3200,
  },
  {
    // Etap IV: fixed test event with exactly 2 seats, per the project brief, for exercising
    // the sold-out / waitlist flow without needing to fill an 80-seat hall first.
    _id: "waitlist-test",
    title: "Pokaz testowy (lista oczekujących)",
    startsAt: "2026-11-23T20:00:00.000Z",
    hall: "Sala testowa",
    seats: ["A1", "A2"],
    description: "Wydarzenie testowe z dokładnie dwoma miejscami, do testowania listy oczekujących.",
    durationMinutes: 90,
    genre: "Test",
    priceMinor: 3200,
  },
  // Etap V: upcoming screenings, so partners and AI assistants ("find me a seat for Friday")
  // have something in the future to search for. Times are UTC (18:00 UTC = 19:00 in Warsaw).
  {
    _id: "seans-2026-12-04-1900",
    title: "Kosmiczna podróż",
    startsAt: "2026-12-04T18:00:00.000Z",
    hall: "Sala 1",
    seats: generateCinemaSeats(),
    description: "Epicka podróż przez czasoprzestrzeń w poszukiwaniu nowego domu dla ludzkości.",
    durationMinutes: 169,
    genre: "Sci-Fi / Przygodowy",
    priceMinor: 3200,
  },
  {
    _id: "seans-2026-12-04-2130",
    title: "Diuna: Część Druga",
    startsAt: "2026-12-04T20:30:00.000Z",
    hall: "Sala 2",
    seats: generateCinemaSeats(),
    description: "Paul Atryda jednoczy siły z Chani i Fremenami, aby dokonać zemsty na spiskowcach.",
    durationMinutes: 166,
    genre: "Sci-Fi / Akcja",
    priceMinor: 3200,
  },
  {
    _id: "seans-2026-12-05-1700",
    title: "Oppenheimer",
    startsAt: "2026-12-05T16:00:00.000Z",
    hall: "Sala 1",
    seats: generateCinemaSeats(),
    description: "Historia amerykańskiego fizyka J. Roberta Oppenheimera i prac nad bombą atomową.",
    durationMinutes: 180,
    genre: "Biograficzny / Dramat",
    priceMinor: 3200,
  },
  {
    _id: "seans-2026-12-11-2000",
    title: "Kosmiczna podróż",
    startsAt: "2026-12-11T19:00:00.000Z",
    hall: "Sala 2",
    seats: generateCinemaSeats(),
    description: "Epicka podróż przez czasoprzestrzeń w poszukiwaniu nowego domu dla ludzkości.",
    durationMinutes: 169,
    genre: "Sci-Fi / Przygodowy",
    priceMinor: 3200,
  },
];

/**
 * Per-seat price for an event in minor units (grosze), falling back to the
 * server-wide STRIPE_TICKET_PRICE_MINOR default when the event has none set.
 */
export function getEventPriceMinor(event: EventDocument): number {
  return event.priceMinor ?? getStripeConfig().ticketPriceMinor;
}

// In-memory store definition for offline testing or when MongoDB Atlas IP is blocked
interface InMemoryStore {
  events: EventDocument[];
  reservations: ReservationDocument[];
}

declare global {
  var _inMemoryStore: InMemoryStore | undefined;
}

function getMemoryStore(): InMemoryStore {
  if (!global._inMemoryStore) {
    global._inMemoryStore = {
      events: JSON.parse(JSON.stringify(INITIAL_EVENTS)),
      reservations: [],
    };
  }
  return global._inMemoryStore;
}

/**
 * Returns reservation timeout in minutes from env (defaults to 15, or 2 for testing).
 * Accepts fractional minutes (e.g. "0.05" = 3s) so fast integration test runs can use a
 * short-but-nonzero window instead of a literal 0, which would expire before any request
 * after the reservation call could ever reach it.
 */
export function getReservationTimeoutMinutes(): number {
  const envVal = process.env.RESERVATION_TIMEOUT_MINUTES;
  if (envVal === undefined || envVal === "") return 15;
  const parsed = parseFloat(envVal);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 15;
}

/**
 * Generates a unique user-friendly ticket code (e.g. TKT-F7-A1B2C3).
 */
export function generateTicketCode(seatId: string): string {
  const randomPart = randomBytes(3).toString("hex").toUpperCase();
  return `TKT-${seatId.toUpperCase()}-${randomPart}`;
}

/**
 * Ensures the seeded events exist in MongoDB and match INITIAL_EVENTS, upserting each one
 * individually rather than only seeding an empty collection. INITIAL_EVENTS is the sole source
 * of truth for event content (there's no admin UI to edit an event), so this also backfills
 * fields a database seeded under an earlier phase predates - e.g. priceMinor was added after
 * the first three events were already seeded, and Etap IV's waitlist-test event didn't exist
 * yet at all.
 */
export async function ensureInitialEventsSeeded(): Promise<void> {
  const db = await getDb();
  if (!db) return;

  const collection = db.collection<EventDocument>("events");
  await Promise.all(
    INITIAL_EVENTS.map((event) => collection.updateOne({ _id: event._id }, { $set: event }, { upsert: true }))
  );
}

/**
 * Retrieves all events from MongoDB or in-memory fallback.
 */
export async function getAllEvents(): Promise<EventDocument[]> {
  const db = await getDb();
  if (db) {
    await ensureInitialEventsSeeded();
    return db.collection<EventDocument>("events").find().toArray();
  }

  return getMemoryStore().events;
}

/**
 * Retrieves a single event by its ID.
 */
export async function getEventById(eventId: string): Promise<EventDocument | null> {
  const db = await getDb();
  if (db) {
    await ensureInitialEventsSeeded();
    return db.collection<EventDocument>("events").findOne({ _id: eventId });
  }

  const found = getMemoryStore().events.find((e) => e._id === eventId);
  return found ?? null;
}

/**
 * Retrieves all taken seat IDs for an event.
 * A seat is taken if:
 * 1. It is purchased (status: "PURCHASED")
 * 2. It has an active, non-expired reservation (status: "RESERVED" and expiresAt > now)
 */
export async function getTakenSeats(eventId: string): Promise<string[]> {
  const now = new Date();
  const db = await getDb();

  if (db) {
    const activeReservations = await db.collection<ReservationDocument>("reservations").find({
      eventId,
      $or: [
        { status: "PURCHASED" },
        { status: "RESERVED", expiresAt: { $gt: now } },
      ],
    }).toArray();

    return activeReservations.flatMap((res) => res.seatIds);
  }

  // In-memory fallback
  const store = getMemoryStore();
  const activeReservations = store.reservations.filter((res) => {
    if (res.eventId !== eventId) return false;
    if (res.status === "PURCHASED") return true;
    if (res.status === "RESERVED") {
      const expiry = new Date(res.expiresAt);
      return expiry > now;
    }
    return false;
  });

  return activeReservations.flatMap((res) => res.seatIds);
}

/**
 * Creates a single reservation holding all requested seats if every one of them is free.
 */
export async function createReservation({
  eventId,
  seatIds,
  customerName,
  email,
  partnerId,
  channel,
}: {
  eventId: string;
  seatIds: string[];
  customerName: string;
  email: string;
  // Etap V: set when a partner (REST API or MCP) reserves on behalf of its customer.
  partnerId?: string;
  channel?: ReservationChannel;
}): Promise<CreateReservationResponse> {
  const event = await getEventById(eventId);
  if (!event) {
    throw new Error("EVENT_NOT_FOUND");
  }

  const requestedSeats = [...new Set(seatIds)].sort();
  if (
    requestedSeats.length === 0 ||
    requestedSeats.length > MAX_SEATS_PER_RESERVATION ||
    !requestedSeats.every((seat) => event.seats.includes(seat))
  ) {
    throw new Error("SEAT_INVALID");
  }

  const db = await getDb();

  const now = new Date();
  const expiresAt = new Date(now.getTime() + getReservationTimeoutMinutes() * 60 * 1000);
  const amount = getEventPriceMinor(event) * requestedSeats.length;
  const candidate: ReservationDocument = {
    _id: randomUUID(),
    eventId,
    seatIds: requestedSeats,
    customerName: customerName.trim(),
    email: email.trim().toLowerCase(),
    code: generateTicketCode(requestedSeats[0]),
    status: "RESERVED",
    createdAt: now,
    expiresAt,
    amount,
    ...(partnerId ? { partnerId, channel: channel ?? "api" } : {}),
  };

  if (db) {
    await ensureIndexes(db);
    return createReservationInMongo(db, candidate);
  }
  return createReservationInMemory(candidate);
}

function toReservationResponse(reservation: ReservationDocument): CreateReservationResponse {
  return {
    reservationId: reservation._id,
    expiresAt: new Date(reservation.expiresAt).toISOString(),
    code: reservation.code,
    seatIds: reservation.seatIds,
    amount: reservation.amount,
  };
}

function sameSeats(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((seat) => b.includes(seat));
}

// Etap V: the idempotent replay of an identical request must stay within one owner, otherwise
// partner-b reserving the same seat for the same e-mail would get partner-a's reservation.
function sameOwner(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? null) === (b ?? null);
}

function isHoldingSeats(reservation: ReservationDocument, now: Date): boolean {
  if (reservation.status === "PURCHASED") return true;
  return reservation.status === "RESERVED" && new Date(reservation.expiresAt) > now;
}

/**
 * Check-and-insert runs without awaiting, so concurrent requests cannot interleave.
 * An identical request (same email and seats) returns the existing reservation.
 */
function createReservationInMemory(candidate: ReservationDocument): CreateReservationResponse {
  const store = getMemoryStore();
  const now = new Date();
  const holding = store.reservations.filter(
    (r) => r.eventId === candidate.eventId && isHoldingSeats(r, now)
  );

  const duplicate = holding.find(
    (r) =>
      r.status === "RESERVED" &&
      r.email === candidate.email &&
      sameOwner(r.partnerId, candidate.partnerId) &&
      sameSeats(r.seatIds, candidate.seatIds)
  );
  if (duplicate) return toReservationResponse(duplicate);

  if (holding.some((r) => r.seatIds.some((seat) => candidate.seatIds.includes(seat)))) {
    throw new Error("SEAT_ALREADY_TAKEN");
  }

  store.reservations.push(candidate);
  return toReservationResponse(candidate);
}

// Expired locks are only taken over after this grace period so a purchase racing the expiry can finish
const SEAT_LOCK_TAKEOVER_GRACE_MS = 5000;

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === 11000;
}

/**
 * Acquires one lock document per seat (in sorted order) via conditional upsert; a held,
 * unexpired lock makes the upsert collide on _id, which MongoDB rejects atomically.
 */
async function createReservationInMongo(
  db: Db,
  candidate: ReservationDocument
): Promise<CreateReservationResponse> {
  const locks = db.collection<SeatLockDocument>("seatLocks");
  const reservations = db.collection<ReservationDocument>("reservations");
  const now = new Date();
  const takeoverBefore = new Date(now.getTime() - SEAT_LOCK_TAKEOVER_GRACE_MS);
  const acquired: string[] = [];

  try {
    for (const seatId of candidate.seatIds) {
      const lockId = `${candidate.eventId}:${seatId}`;
      try {
        await locks.findOneAndUpdate(
          { _id: lockId, status: "RESERVED", expiresAt: { $lte: takeoverBefore } },
          {
            $set: {
              eventId: candidate.eventId,
              seatId,
              reservationId: candidate._id,
              email: candidate.email,
              seatIds: candidate.seatIds,
              code: candidate.code,
              status: "RESERVED",
              expiresAt: new Date(candidate.expiresAt),
              amount: candidate.amount,
              partnerId: candidate.partnerId,
            },
          },
          { upsert: true }
        );
        acquired.push(lockId);
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;

        if (acquired.length === 0) {
          const holder = await locks.findOne({ _id: lockId });
          if (
            holder &&
            holder.status === "RESERVED" &&
            holder.expiresAt > now &&
            holder.email === candidate.email &&
            sameOwner(holder.partnerId, candidate.partnerId) &&
            sameSeats(holder.seatIds, candidate.seatIds)
          ) {
            return {
              reservationId: holder.reservationId,
              expiresAt: holder.expiresAt.toISOString(),
              code: holder.code,
              seatIds: holder.seatIds,
              amount: holder.amount,
            };
          }
        }
        throw new Error("SEAT_ALREADY_TAKEN");
      }
    }

    // Guards against reservations that were stored before seat locks existed
    const conflicting = await reservations.findOne({
      _id: { $ne: candidate._id },
      eventId: candidate.eventId,
      seatIds: { $in: candidate.seatIds },
      $or: [{ status: "PURCHASED" }, { status: "RESERVED", expiresAt: { $gt: now } }],
    });
    if (conflicting) throw new Error("SEAT_ALREADY_TAKEN");

    await reservations.insertOne(candidate);
    return toReservationResponse(candidate);
  } catch (error) {
    if (acquired.length > 0) {
      await locks.deleteMany({ _id: { $in: acquired }, reservationId: candidate._id });
    }
    throw error;
  }
}

declare global {
  var _cinemaIndexesPromise: Promise<void> | undefined;
}

function ensureIndexes(db: Db): Promise<void> {
  if (!global._cinemaIndexesPromise) {
    const reservations = db.collection<ReservationDocument>("reservations");
    global._cinemaIndexesPromise = Promise.all([
      reservations.createIndex({ eventId: 1, status: 1, expiresAt: 1 }),
      reservations.createIndex({ code: 1 }),
    ])
      .then(() => undefined)
      .catch((error) => {
        global._cinemaIndexesPromise = undefined;
        console.warn("[MongoDB] Failed to create indexes:", error);
      });
  }
  return global._cinemaIndexesPromise;
}

export interface PurchaseResult {
  code: string;
  reservation: ReservationDocument;
  // True only for the call that actually performed RESERVED -> PURCHASED, so callers (the
  // Stripe webhook) can award loyalty points and send the confirmation email exactly once,
  // even when the same webhook event is delivered more than once.
  firstTransition: boolean;
}

export interface PurchaseOptions {
  // Etap V: "partner" for a partner-confirmed sale (no Stripe payment, settled monthly).
  soldVia?: "partner" | "stripe";
}

/**
 * Purchases a reservation and confirms the ticket.
 * Idempotent: purchasing an already purchased reservation returns the same code.
 * Fails if reservation does not exist or has expired.
 *
 * Etap V: this is the single place a RESERVED -> PURCHASED transition happens, whichever
 * path triggered it (Stripe webhook, partner confirm, legacy purchase endpoint), so it is
 * also where the partner's ticket.purchased event is emitted - exactly once, on the call
 * that actually performed the transition.
 */
export async function purchaseReservation(
  idOrCode: string,
  options: PurchaseOptions = {}
): Promise<PurchaseResult> {
  const db = await getDb();
  const now = new Date();
  const result = db
    ? await purchaseReservationInMongo(db, idOrCode, now, options)
    : purchaseReservationInMemory(idOrCode, now, options);
  if (result.firstTransition) {
    await notifyPartnerOfTransition(result.reservation, "ticket.purchased");
  }
  return result;
}

function purchaseReservationInMemory(idOrCode: string, now: Date, options: PurchaseOptions): PurchaseResult {
  const reservation = getMemoryStore().reservations.find(
    (r) => r._id === idOrCode || r.code === idOrCode
  );
  if (!reservation) {
    throw new Error("RESERVATION_NOT_FOUND");
  }

  if (reservation.status === "PURCHASED") {
    return { code: reservation.code, reservation, firstTransition: false };
  }

  if (reservation.status === "EXPIRED" || new Date(reservation.expiresAt) <= now) {
    reservation.status = "EXPIRED";
    throw new Error("RESERVATION_EXPIRED");
  }

  reservation.status = "PURCHASED";
  reservation.purchasedAt = now;
  if (options.soldVia) reservation.soldVia = options.soldVia;
  return { code: reservation.code, reservation, firstTransition: true };
}

/**
 * RESERVED -> PURCHASED happens in a single conditional update, so concurrent purchases
 * and expiry cannot interleave with it; only one caller performs the transition.
 */
async function purchaseReservationInMongo(
  db: Db,
  idOrCode: string,
  now: Date,
  options: PurchaseOptions
): Promise<PurchaseResult> {
  const reservations = db.collection<ReservationDocument>("reservations");
  const match = { $or: [{ _id: idOrCode }, { code: idOrCode }] };

  const purchased = await reservations.findOneAndUpdate(
    { ...match, status: "RESERVED", expiresAt: { $gt: now } },
    { $set: { status: "PURCHASED", purchasedAt: now, ...(options.soldVia ? { soldVia: options.soldVia } : {}) } },
    { returnDocument: "after" }
  );

  if (purchased) {
    await db
      .collection<SeatLockDocument>("seatLocks")
      .updateMany({ reservationId: purchased._id }, { $set: { status: "PURCHASED" } });
    return { code: purchased.code, reservation: purchased, firstTransition: true };
  }

  const existing = await reservations.findOne(match);
  if (!existing) {
    throw new Error("RESERVATION_NOT_FOUND");
  }

  if (existing.status === "PURCHASED") {
    return { code: existing.code, reservation: existing, firstTransition: false };
  }

  await reservations.updateOne(
    { _id: existing._id, status: "RESERVED", expiresAt: { $lte: now } },
    { $set: { status: "EXPIRED" } }
  );
  throw new Error("RESERVATION_EXPIRED");
}

/**
 * Retrieves a reservation with associated event details.
 */
export async function getReservationDetails(idOrCode: string): Promise<{
  reservation: ReservationDocument;
  event: EventDocument | null;
  isExpired: boolean;
} | null> {
  const db = await getDb();
  let reservation: ReservationDocument | null = null;

  if (db) {
    reservation = await db.collection<ReservationDocument>("reservations").findOne({
      $or: [{ _id: idOrCode }, { code: idOrCode }],
    });
  } else {
    reservation =
      getMemoryStore().reservations.find(
        (r) => r._id === idOrCode || r.code === idOrCode
      ) ?? null;
  }

  if (!reservation) {
    return null;
  }

  const now = new Date();
  const expiryDate = new Date(reservation.expiresAt);
  const isExpired = reservation.status !== "PURCHASED" && expiryDate <= now;

  if (isExpired && reservation.status === "RESERVED") {
    await finalizeExpiredReservation(db, reservation);
  }

  const event = await getEventById(reservation.eventId);

  return {
    reservation,
    event,
    isExpired,
  };
}

/**
 * First caller to observe a reservation as expired (any read goes through here) marks it
 * EXPIRED and, if it had spent loyalty points, refunds them exactly once — guarded by an
 * atomic conditional update so a concurrent read can't double-refund. Returns whether THIS
 * call was the one that performed the finalization (false if it lost a race, or if the
 * reservation was already finalized) — callers that react to "a seat just freed up" (Etap IV
 * waitlist) must only act on true, or two racing callers could both think they own the seat.
 */
async function finalizeExpiredReservation(db: Db | null, reservation: ReservationDocument): Promise<boolean> {
  const pointsToRefund = reservation.pointsUsed ?? 0;

  if (db) {
    const result = await db.collection<ReservationDocument>("reservations").updateOne(
      { _id: reservation._id, status: "RESERVED", pointsRefunded: { $ne: true } },
      { $set: { status: "EXPIRED", pointsRefunded: true } }
    );
    if (result.modifiedCount !== 1) return false;
  } else {
    if (reservation.status !== "RESERVED" || reservation.pointsRefunded) return false;
    reservation.status = "EXPIRED";
    reservation.pointsRefunded = true;
  }

  // Etap V: only the call that won the transition gets here, so the partner gets exactly one
  // reservation.expired per reservation.
  await notifyPartnerOfTransition({ ...reservation, status: "EXPIRED" }, "reservation.expired");

  if (pointsToRefund > 0) {
    await getLoyaltyProvider()
      .adjustBalance(reservation.email, pointsToRefund)
      .catch((error) => console.warn("[loyalty] Failed to refund points for expired reservation:", error));
  }
  return true;
}

export interface FreedSeat {
  seatId: string;
  reservationId: string;
}

/**
 * Scans every RESERVED reservation for an event that's now past its expiresAt, finalizes
 * each (same guarantee as finalizeExpiredReservation above), and returns which seats were
 * actually freed by this call. Etap IV's waitlist uses this as its one hook into "a seat
 * just became available" — it is read-triggered (called from the event/waitlist status
 * routes), not cron-driven, since Vercel's free-tier cron only runs once a day.
 */
export async function finalizeExpiredReservationsForEvent(eventId: string): Promise<FreedSeat[]> {
  const db = await getDb();
  const now = new Date();
  const freed: FreedSeat[] = [];

  const candidates = db
    ? await db
        .collection<ReservationDocument>("reservations")
        .find({ eventId, status: "RESERVED", expiresAt: { $lte: now } })
        .toArray()
    : getMemoryStore().reservations.filter(
        (r) => r.eventId === eventId && r.status === "RESERVED" && new Date(r.expiresAt) <= now
      );

  for (const reservation of candidates) {
    const wasFreedByThisCall = await finalizeExpiredReservation(db, reservation);
    if (wasFreedByThisCall) {
      for (const seatId of reservation.seatIds) freed.push({ seatId, reservationId: reservation._id });
    }
  }

  return freed;
}

/**
 * Etap V: finalizes every partner reservation that's past its expiresAt (across all events)
 * so the partner gets reservation.expired even if nobody reads that reservation again.
 * Expiry is read-triggered in this codebase (see finalizeExpiredReservationsForEvent), so
 * this sweep runs on partner/MCP traffic, event detail reads and the daily cron.
 */
export async function finalizeExpiredPartnerReservations(limit = 100): Promise<number> {
  const db = await getDb();
  const now = new Date();

  const candidates = db
    ? await db
        .collection<ReservationDocument>("reservations")
        .find({ partnerId: { $exists: true }, status: "RESERVED", expiresAt: { $lte: now } })
        .limit(limit)
        .toArray()
    : getMemoryStore()
        .reservations.filter(
          (r) => r.partnerId && r.status === "RESERVED" && new Date(r.expiresAt) <= now
        )
        .slice(0, limit);

  let finalized = 0;
  for (const reservation of candidates) {
    if (await finalizeExpiredReservation(db, reservation)) finalized++;
  }
  return finalized;
}

/** Pure helper: an event is sold out once every seat is purchased or validly reserved. */
export function isEventSoldOut(event: EventDocument, takenSeats: string[]): boolean {
  return takenSeats.length >= event.seats.length;
}

/**
 * Forces a still-RESERVED reservation to expire immediately instead of waiting out its TTL
 * (Etap IV: a customer leaving the waitlist, or a bounced offer e-mail, both mean the seat
 * should go back into the pool right away). A later read still goes through the normal
 * finalize-on-read path, so points get refunded exactly once the same way as any other
 * expiry.
 */
export async function forceExpireReservationNow(reservationId: string): Promise<void> {
  const db = await getDb();
  const now = new Date(0);
  if (db) {
    await db
      .collection<ReservationDocument>("reservations")
      .updateOne({ _id: reservationId, status: "RESERVED" }, { $set: { expiresAt: now } });
    return;
  }
  const reservation = getMemoryStore().reservations.find((r) => r._id === reservationId);
  if (reservation && reservation.status === "RESERVED") {
    reservation.expiresAt = now;
  }
}

/**
 * Derives the public `{ status, amount, expiresAt, code? }` shape from a reservation,
 * per the GET /api/reservations/:id contract. The ticket code is only exposed once paid.
 */
export function toReservationStatusFields(
  reservation: ReservationDocument,
  isExpired: boolean
): {
  status: "held" | "paid" | "expired";
  amount: number;
  expiresAt: string;
  code?: string;
  pointsUsed?: number;
  pointsEarned?: number;
} {
  const status = reservation.status === "PURCHASED" ? "paid" : isExpired ? "expired" : "held";
  return {
    status,
    amount: reservation.amount,
    expiresAt: new Date(reservation.expiresAt).toISOString(),
    ...(status === "paid" ? { code: reservation.code } : {}),
    ...(reservation.pointsUsed !== undefined ? { pointsUsed: reservation.pointsUsed } : {}),
    ...(status === "paid" && reservation.pointsEarned !== undefined
      ? { pointsEarned: reservation.pointsEarned }
      : {}),
  };
}

/**
 * Records the Stripe Checkout Session currently open for a reservation, so a repeat
 * checkout call can reuse it instead of creating a second payable session.
 */
export async function setReservationStripeSession(
  reservationId: string,
  stripeSessionId: string
): Promise<void> {
  const db = await getDb();
  if (db) {
    await db
      .collection<ReservationDocument>("reservations")
      .updateOne({ _id: reservationId }, { $set: { stripeSessionId } });
    return;
  }

  const reservation = getMemoryStore().reservations.find((r) => r._id === reservationId);
  if (reservation) reservation.stripeSessionId = stripeSessionId;
}

/**
 * Commits the points a customer spends on a reservation, exactly once: the amount is
 * deducted from their loyalty balance, and recorded on the reservation so a retried or
 * concurrent checkout call for the same reservation never deducts twice (Etap III Karta B).
 *
 * The "not yet committed" check is made atomic per backend — otherwise two concurrent
 * checkout calls (the same double-click / parallel-request pattern the Etap I/II criteria
 * test for double-booking) would both read pointsUsed as unset and both deduct, exactly the
 * class of bug those criteria exist to catch, just against the wallet instead of a seat.
 */
export async function commitReservationPoints(
  reservation: ReservationDocument,
  points: number
): Promise<void> {
  if (reservation.pointsUsed !== undefined) return;
  if (points <= 0) {
    reservation.pointsUsed = 0;
    return;
  }

  const db = await getDb();

  if (db) {
    const won = await db
      .collection<ReservationDocument>("reservations")
      .findOneAndUpdate(
        { _id: reservation._id, pointsUsed: { $exists: false } },
        { $set: { pointsUsed: points } },
        { returnDocument: "after" }
      );

    if (!won) {
      // Lost the race: another call already committed points for this reservation.
      const existing = await db
        .collection<ReservationDocument>("reservations")
        .findOne({ _id: reservation._id });
      reservation.pointsUsed = existing?.pointsUsed ?? 0;
      return;
    }

    reservation.pointsUsed = points;
    try {
      await getLoyaltyProvider().adjustBalance(reservation.email, -points);
    } catch (error) {
      // Roll back the mark so a retry can cleanly recommit instead of silently granting a
      // discount that was never actually deducted from the customer's balance.
      await db
        .collection<ReservationDocument>("reservations")
        .updateOne({ _id: reservation._id }, { $unset: { pointsUsed: "" } });
      reservation.pointsUsed = undefined;
      throw error;
    }
    return;
  }

  // In-memory: this check-then-mark runs as one synchronous turn (no await yet), so a
  // concurrent call racing through the same `await getDb()` above can only ever observe it
  // fully applied or not at all once its own turn resumes.
  if (reservation.pointsUsed !== undefined) return;
  reservation.pointsUsed = points;
  try {
    await getLoyaltyProvider().adjustBalance(reservation.email, -points);
  } catch (error) {
    reservation.pointsUsed = undefined;
    throw error;
  }
}

/**
 * Awards loyalty points for the card-paid part of a purchase and records them on the
 * reservation (Etap III Karta A). Call only once, on the webhook call that performed the
 * RESERVED -> PURCHASED transition (see PurchaseResult.firstTransition) — a redelivered
 * Stripe event for an already-purchased reservation must never call this again.
 *
 * A Voucherify outage here must not fail the webhook: the ticket is already sold by this
 * point, and the "firstTransition" guard means this never runs again for this reservation,
 * so throwing would permanently lose the points with no retry ever seeing them credited.
 * We log and skip the credit instead, matching how the confirmation e-mail is handled.
 */
export async function awardPurchasePoints(reservation: ReservationDocument): Promise<number> {
  const paidByCard = reservation.amount - (reservation.pointsUsed ?? 0);
  const pointsEarned = pointsEarnedForCardAmount(paidByCard);

  if (pointsEarned > 0) {
    try {
      await getLoyaltyProvider().adjustBalance(reservation.email, pointsEarned);
    } catch (error) {
      console.warn("[loyalty] Failed to award purchase points, skipping credit:", error);
      return 0;
    }
  }

  const db = await getDb();
  if (db) {
    await db
      .collection<ReservationDocument>("reservations")
      .updateOne({ _id: reservation._id }, { $set: { pointsEarned } });
  } else {
    const stored = getMemoryStore().reservations.find((r) => r._id === reservation._id);
    if (stored) stored.pointsEarned = pointsEarned;
  }

  return pointsEarned;
}
