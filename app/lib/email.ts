// Transactional emails via Resend (Etap III purchase confirmation, Etap IV waitlist offer).
// No verified domain, so sends go from onboarding@resend.dev and only actually deliver to
// the account owner's address or a published *.resend.dev test address — everything else
// is accepted by the API but silently undelivered. That's expected in test mode, so a send
// failure here must never fail the purchase/offer itself (callers never await-and-throw).
import { EventDocument, ReservationDocument, WaitlistEntryDocument } from "./types";

const RESEND_API_URL = "https://api.resend.com/emails";
const FROM_ADDRESS = "Kino Gwiazda <onboarding@resend.dev>";

export function isResendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

export function getAppBaseUrl(): string {
  return process.env.APP_BASE_URL ?? "http://localhost:3000";
}

function formatPln(amountMinor: number): string {
  return `${(amountMinor / 100).toFixed(2)} zł`;
}

interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

function fromLines(lines: string[]): Pick<EmailContent, "text" | "html"> {
  const text = lines.join("\n");
  const html = `<pre style="font:14px/1.5 monospace">${lines
    .map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;"))
    .join("\n")}</pre>`;
  return { text, html };
}

/**
 * Sends a built email via Resend. Never throws — a failure (including the expected "can't
 * send to this address in test mode" case) is logged and swallowed so it can never block
 * the purchase or waitlist offer that triggered it.
 */
async function send(to: string, content: EmailContent): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn("[email] RESEND_API_KEY not set, skipping send");
    return;
  }

  try {
    const res = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: FROM_ADDRESS, to: [to], ...content }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(`[email] Resend rejected the e-mail (${res.status}): ${body}`);
    }
  } catch (error) {
    console.warn("[email] Failed to reach Resend:", error);
  }
}

export interface PurchaseConfirmationInput {
  reservation: ReservationDocument;
  event: EventDocument | null;
}

function buildConfirmationEmail({ reservation, event }: PurchaseConfirmationInput): EmailContent {
  const paidByCard = reservation.amount - (reservation.pointsUsed ?? 0);
  const seatLabel = reservation.seatIds.join(", ");
  const subject = `Twój bilet: ${event?.title ?? "Kino Gwiazda"} (${reservation.code})`;

  const lines = [
    `Film: ${event?.title ?? "—"}`,
    `Sala: ${event?.hall ?? "—"}`,
    `Miejsce: ${seatLabel}`,
    `Kod biletu: ${reservation.code}`,
    "",
    "Podsumowanie płatności:",
    // Etap V: a partner-confirmed sale is settled between the partner and the cinema monthly.
    ...(reservation.soldVia === "partner"
      ? [`- Sprzedaż przez partnera: ${formatPln(reservation.amount)} (płatność u partnera)`]
      : [
          `- Zapłacono kartą: ${formatPln(paidByCard)}`,
          ...(reservation.pointsUsed ? [`- Zapłacono punktami: ${reservation.pointsUsed} pkt`] : []),
          ...(reservation.pointsEarned ? [`- Zebrane punkty: ${reservation.pointsEarned} pkt`] : []),
        ]),
  ];

  return { subject, ...fromLines(lines) };
}

export async function sendPurchaseConfirmationEmail(input: PurchaseConfirmationInput): Promise<void> {
  await send(input.reservation.email, buildConfirmationEmail(input));
}

export interface WaitlistOfferEmailInput {
  entry: WaitlistEntryDocument;
  event: EventDocument;
  seatId: string;
  reservation: { reservationId: string; expiresAt: string };
}

function buildWaitlistOfferEmail({ event, seatId, reservation }: WaitlistOfferEmailInput): EmailContent {
  const paymentUrl = `${getAppBaseUrl()}/reserve?eventId=${encodeURIComponent(event._id)}&seats=${encodeURIComponent(
    seatId
  )}&reservationId=${encodeURIComponent(reservation.reservationId)}`;
  const deadline = new Date(reservation.expiresAt).toLocaleString("pl-PL", {
    hour: "2-digit",
    minute: "2-digit",
    day: "numeric",
    month: "long",
  });
  const subject = `Zwolniło się miejsce: ${event.title}`;

  const lines = [
    `Zwolniło się dla Ciebie miejsce na: ${event.title}`,
    `Sala: ${event.hall}`,
    `Miejsce: ${seatId}`,
    "",
    `Zapłać tutaj, zanim miejsce wróci do puli: ${paymentUrl}`,
    `Miejsce czeka na Ciebie do: ${deadline}.`,
  ];

  return { subject, ...fromLines(lines) };
}

export async function sendWaitlistOfferEmail(input: WaitlistOfferEmailInput): Promise<void> {
  await send(input.entry.email, buildWaitlistOfferEmail(input));
}
