// Etap V: what a partner can do with reservations. Both the REST API and the MCP tools go
// through here, so ownership, channel rules and response shapes are defined exactly once.
//
// Ownership: a reservation made with another key - or by the public site - is reported as
// reservation_not_found (404), never 403, so ids can't be probed across partners.
import {
  createReservation,
  getEventById,
  getReservationDetails,
  purchaseReservation,
} from "../events-service";
import { sendPurchaseConfirmationEmail } from "../email";
import { runInBackground } from "../background";
import { isValidUuid, validatePartnerReservationPayload, type PartnerReservationInput } from "../validation";
import type { ReservationChannel, ReservationDocument } from "../types";
import { PartnerError } from "./errors";
import { scheduleExpiryWatch } from "./maintenance";

export interface PartnerReservationCreated {
  reservationId: string;
  expiresAt: string;
}

export interface PartnerReservationStatus {
  status: "held" | "paid" | "expired";
  expiresAt: string;
  code?: string;
}

export function parsePartnerReservationInput(body: unknown): PartnerReservationInput {
  const result = validatePartnerReservationPayload(body);
  if (!result.ok) throw new PartnerError(400, "validation_error", result.error);
  return result.value;
}

export async function createPartnerReservation(
  partnerId: string,
  channel: ReservationChannel,
  input: PartnerReservationInput
): Promise<PartnerReservationCreated> {
  const created = await createReservation({
    eventId: input.eventId,
    seatIds: [input.seatId],
    customerName: input.customerName,
    email: input.email,
    partnerId,
    channel,
  });
  scheduleExpiryWatch(created.reservationId, input.eventId, created.expiresAt);
  return { reservationId: created.reservationId, expiresAt: created.expiresAt };
}

async function loadOwnedReservation(partnerId: string, reservationId: string) {
  const notFound = new PartnerError(404, "reservation_not_found", "Reservation not found");
  if (!isValidUuid(reservationId)) throw notFound;
  const details = await getReservationDetails(reservationId);
  if (!details || details.reservation.partnerId !== partnerId || details.reservation._id !== reservationId) {
    throw notFound;
  }
  return details;
}

function toStatus(reservation: ReservationDocument, isExpired: boolean): PartnerReservationStatus {
  const status = reservation.status === "PURCHASED" ? "paid" : isExpired || reservation.status === "EXPIRED" ? "expired" : "held";
  return {
    status,
    expiresAt: new Date(reservation.expiresAt).toISOString(),
    ...(status === "paid" ? { code: reservation.code } : {}),
  };
}

export async function getPartnerReservation(partnerId: string, reservationId: string): Promise<PartnerReservationStatus> {
  const { reservation, isExpired } = await loadOwnedReservation(partnerId, reservationId);
  return toStatus(reservation, isExpired);
}

/**
 * Confirms the sale (the partner collected the money; settled monthly, no Stripe). Idempotent:
 * confirming an already-sold reservation returns the same code. Reservations made through MCP
 * can't be confirmed - the AI assistant can't take payment, the customer pays at paymentUrl.
 */
export async function confirmPartnerReservation(partnerId: string, reservationId: string): Promise<{ code: string }> {
  const { reservation, isExpired } = await loadOwnedReservation(partnerId, reservationId);

  if (reservation.status === "PURCHASED") return { code: reservation.code };
  if (isExpired || reservation.status === "EXPIRED") {
    throw new PartnerError(410, "reservation_expired", "Reservation expired, the seat went back to the pool");
  }
  if (reservation.channel === "mcp") {
    throw new PartnerError(
      409,
      "payment_required",
      "This reservation was made through the MCP server; the customer pays for it at its paymentUrl"
    );
  }

  const result = await purchaseReservation(reservation._id, { soldVia: "partner" });
  if (result.firstTransition) {
    const sold = result.reservation;
    runInBackground("partner-confirmation-email", async () => {
      const event = await getEventById(sold.eventId);
      await sendPurchaseConfirmationEmail({ reservation: sold, event });
    });
  }
  return { code: result.code };
}

export function buildPaymentUrl(baseUrl: string, reservation: { eventId: string; seatId: string; reservationId: string }): string {
  const url = new URL("/reserve", baseUrl);
  url.searchParams.set("eventId", reservation.eventId);
  url.searchParams.set("seats", reservation.seatId);
  url.searchParams.set("reservationId", reservation.reservationId);
  return url.toString();
}
