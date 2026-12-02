// Etap V: the one reservation logic behind the partner REST API (Karta A) and the MCP server
// (Karta C). Both only call into this module; it wraps events-service and adds partner
// ownership, so the two surfaces can't drift apart in behaviour.
import { after } from "next/server";
import {
  createReservation,
  finalizeExpiredPartnerReservations,
  getReservationDetails,
  getTakenSeats,
  isEventSoldOut,
  purchaseReservation,
  toReservationStatusFields,
} from "./events-service";
import { getCachedEventById, getCachedEvents } from "./cached-events";
import { advanceWaitlistForEvent } from "./waitlist-service";
import { retryDueDeliveries } from "./partner-webhooks";
import type { Partner } from "./partner-auth";
import type { EventDetailResponse, EventDocument, ReservationChannel, ReservationDocument } from "./types";

export interface PartnerReservationInput {
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
}

export interface PartnerReservationStatus {
  status: "held" | "paid" | "expired";
  expiresAt: string;
  code?: string;
}

// ---------------------------------------------------------------------------
// Background sweep: expired partner reservations -> reservation.expired, webhook retries
// ---------------------------------------------------------------------------

const SWEEP_INTERVAL_MS = 10_000;

declare global {
  var _partnerSweepLastRun: number | undefined;
}

export async function runPartnerSweep(): Promise<{ expired: number; retried: number }> {
  const expired = await finalizeExpiredPartnerReservations();
  const retried = await retryDueDeliveries();
  return { expired, retried };
}

/**
 * Expiry in this codebase is read-triggered (Etap IV), so partner traffic, MCP calls and
 * event page reads kick this off - at most once per 10 s per instance, after the response.
 */
export function schedulePartnerSweep(): void {
  const now = Date.now();
  if (global._partnerSweepLastRun && now - global._partnerSweepLastRun < SWEEP_INTERVAL_MS) return;
  global._partnerSweepLastRun = now;

  const task = () => runPartnerSweep().then(() => undefined).catch((error) => console.error("[partner-sweep] Failed:", error));
  try {
    after(task);
  } catch {
    void task();
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Same body as public GET /api/events. */
export async function listEvents(): Promise<EventDocument[]> {
  return getCachedEvents();
}

/** Same body as public GET /api/events/:id. Throws EVENT_NOT_FOUND. */
export async function getEventDetail(eventId: string): Promise<EventDetailResponse> {
  const event = await getCachedEventById(eventId);
  if (!event) throw new Error("EVENT_NOT_FOUND");
  await advanceWaitlistForEvent(eventId);
  const takenSeats = await getTakenSeats(eventId);
  return { event, takenSeats, soldOut: isEventSoldOut(event, takenSeats) };
}

export interface EventSeats {
  eventId: string;
  title: string;
  startsAt: string;
  hall: string;
  priceMinor?: number;
  freeSeats: string[];
  takenSeats: string[];
  soldOut: boolean;
}

export async function getEventSeats(eventId: string): Promise<EventSeats> {
  const { event, takenSeats, soldOut } = await getEventDetail(eventId);
  const taken = new Set(takenSeats);
  return {
    eventId: event._id,
    title: event.title,
    startsAt: event.startsAt,
    hall: event.hall,
    priceMinor: event.priceMinor,
    freeSeats: event.seats.filter((seat) => !taken.has(seat)),
    takenSeats: event.seats.filter((seat) => taken.has(seat)),
    soldOut,
  };
}

const WARSAW_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Calendar date (YYYY-MM-DD) of a screening in the cinema's own time zone. */
export function localDateOf(startsAt: string): string {
  return WARSAW_DATE.format(new Date(startsAt));
}

export interface EventSearchResult {
  eventId: string;
  title: string;
  startsAt: string;
  date: string;
  hall: string;
  genre?: string;
  durationMinutes?: number;
  priceMinor?: number;
  freeSeatCount: number;
  soldOut: boolean;
}

export async function searchEvents(filters: {
  query?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  onlyAvailable?: boolean;
}): Promise<EventSearchResult[]> {
  const query = filters.query?.trim().toLowerCase();
  const events = (await listEvents()).filter((event) => {
    const date = localDateOf(event.startsAt);
    if (filters.date && date !== filters.date) return false;
    if (filters.dateFrom && date < filters.dateFrom) return false;
    if (filters.dateTo && date > filters.dateTo) return false;
    if (query) {
      const haystack = [event.title, event.genre, event.hall, event.description].join(" ").toLowerCase();
      if (!query.split(/\s+/).every((word) => haystack.includes(word))) return false;
    }
    return true;
  });

  const results = await Promise.all(
    events.map(async (event) => {
      const taken = await getTakenSeats(event._id);
      const freeSeatCount = Math.max(0, event.seats.length - taken.length);
      return {
        eventId: event._id,
        title: event.title,
        startsAt: event.startsAt,
        date: localDateOf(event.startsAt),
        hall: event.hall,
        genre: event.genre,
        durationMinutes: event.durationMinutes,
        priceMinor: event.priceMinor,
        freeSeatCount,
        soldOut: freeSeatCount === 0,
      };
    })
  );

  return results
    .filter((r) => !filters.onlyAvailable || !r.soldOut)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

// ---------------------------------------------------------------------------
// Reservations
// ---------------------------------------------------------------------------

export async function reserveSeat(
  partner: Partner,
  input: PartnerReservationInput,
  channel: Exclude<ReservationChannel, "web">
): Promise<{ reservationId: string; expiresAt: string }> {
  const created = await createReservation({
    eventId: input.eventId,
    seatIds: [input.seatId],
    customerName: input.customerName,
    email: input.email,
    partnerId: partner.id,
    channel,
  });
  return { reservationId: created.reservationId, expiresAt: created.expiresAt };
}

/** Loads a reservation only if this partner owns it; anything else is "not found". */
async function loadOwnReservation(
  partner: Partner,
  reservationId: string
): Promise<{ reservation: ReservationDocument; isExpired: boolean }> {
  const details = await getReservationDetails(reservationId);
  // getReservationDetails also matches ticket codes; partners address reservations by id only.
  if (!details || details.reservation._id !== reservationId || details.reservation.partnerId !== partner.id) {
    throw new Error("RESERVATION_NOT_FOUND");
  }
  return { reservation: details.reservation, isExpired: details.isExpired };
}

export async function getPartnerReservation(partner: Partner, reservationId: string): Promise<PartnerReservationStatus> {
  const { reservation, isExpired } = await loadOwnReservation(partner, reservationId);
  const { status, expiresAt, code } = toReservationStatusFields(reservation, isExpired);
  return { status, expiresAt, ...(code ? { code } : {}) };
}

/**
 * Partner-confirmed sale: no Stripe payment, settled with the partner monthly. Idempotent -
 * confirming twice returns the same code. MCP reservations must be paid by the user through
 * their paymentUrl, so they are refused here.
 */
export async function confirmPartnerReservation(partner: Partner, reservationId: string): Promise<{ code: string }> {
  const { reservation, isExpired } = await loadOwnReservation(partner, reservationId);

  if (reservation.status === "PURCHASED") return { code: reservation.code };
  if (reservation.channel === "mcp") throw new Error("PAYMENT_REQUIRED");
  if (isExpired || reservation.status === "EXPIRED") throw new Error("RESERVATION_EXPIRED");

  const { code } = await purchaseReservation(reservation._id, { soldVia: "partner" });
  return { code };
}
