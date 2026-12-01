"use client";

// Etap IV Karta A/B: "Powiadom mnie" signup on a sold-out event, queue position, and the
// pay-now link once a seat is offered. No auth in this app, so the waitlistId is kept in
// localStorage per event — the same spirit as the rest of the app's URL/localStorage-based
// state instead of real sessions.
import { useEffect, useState } from "react";

type PublicStatus = "waiting" | "offered" | "done" | "missed" | "left";

interface StatusResponse {
  status: PublicStatus;
  position: number;
  reservationId?: string;
  offerExpiresAt?: string;
}

const POLL_INTERVAL_MS = 4000;

function storageKey(eventId: string): string {
  return `waitlist:${eventId}`;
}

export default function WaitlistClient({ eventId }: { eventId: string }) {
  const [waitlistId, setWaitlistId] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [payUrl, setPayUrl] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Pick up an existing signup for this event, if any. Deferred to a microtask (rather than
  // set directly in the effect body) so this reads the same as the fetch-driven effects below.
  useEffect(() => {
    queueMicrotask(() => setWaitlistId(localStorage.getItem(storageKey(eventId))));
  }, [eventId]);

  // Poll status while there's something to wait for; this is also what drives the queue
  // forward for this event, same lazy-pull mechanism as the event page itself.
  useEffect(() => {
    if (!waitlistId) return;
    let cancelled = false;

    const poll = () => {
      fetch(`/api/waitlist/${waitlistId}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: StatusResponse | null) => {
          if (!cancelled && data) setStatus(data);
        })
        .catch(() => {});
    };

    poll();
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [waitlistId]);

  // Once offered, fetch the reservation to learn which seat and build the full /reserve
  // link (with points support) — the public waitlist status endpoint intentionally doesn't
  // expose the seat id, only { status, position, reservationId, offerExpiresAt }.
  useEffect(() => {
    if (status?.status !== "offered" || !status.reservationId) return;
    let cancelled = false;
    fetch(`/api/reservations/${status.reservationId}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.reservation) return;
        const seats = (data.reservation.seatIds as string[]).join(",");
        setPayUrl(
          `/reserve?eventId=${encodeURIComponent(eventId)}&seats=${encodeURIComponent(seats)}&reservationId=${encodeURIComponent(status.reservationId!)}`
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [status, eventId]);

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !customerName.trim()) {
      setErrorMessage("Proszę podać imię i nazwisko oraz adres e-mail.");
      return;
    }

    setIsLoading(true);
    setErrorMessage(null);

    try {
      const res = await fetch(`/api/events/${eventId}/waitlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), customerName: customerName.trim() }),
      });
      const data = await res.json();

      if (!res.ok) {
        setErrorMessage(data.error || "Nie udało się zapisać na listę.");
        setIsLoading(false);
        return;
      }

      localStorage.setItem(storageKey(eventId), data.waitlistId);
      setWaitlistId(data.waitlistId);
      setStatus({ status: "waiting", position: data.position });
      setIsLoading(false);
    } catch {
      setErrorMessage("Błąd połączenia. Spróbuj ponownie.");
      setIsLoading(false);
    }
  };

  const handleLeave = async () => {
    if (!waitlistId) return;
    setIsLoading(true);
    try {
      await fetch(`/api/waitlist/${waitlistId}`, { method: "DELETE" });
    } catch {
      // best-effort; the user is leaving either way
    }
    localStorage.removeItem(storageKey(eventId));
    setWaitlistId(null);
    setStatus(null);
    setIsLoading(false);
  };

  const resetAndRejoin = () => {
    if (waitlistId) localStorage.removeItem(storageKey(eventId));
    setWaitlistId(null);
    setStatus(null);
  };

  const cardClass = "w-full mb-8 bg-surface border border-border rounded-2xl p-6";

  if (!waitlistId || !status) {
    return (
      <div className={cardClass}>
        <h2 className="font-semibold mb-1">Brak wolnych miejsc</h2>
        <p className="text-sm text-muted mb-4">
          Wszystkie miejsca na ten seans są zajęte. Zapisz się na listę oczekujących — damy znać mailem,
          gdy tylko ktoś zrezygnuje.
        </p>
        {errorMessage && (
          <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
            {errorMessage}
          </div>
        )}
        <form onSubmit={handleJoin} className="flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            required
            placeholder="Imię i nazwisko"
            value={customerName}
            onChange={(e) => setCustomerName(e.target.value)}
            className="flex-1 px-4 py-2.5 rounded-xl bg-background border border-border placeholder-muted focus:outline-none focus:ring-2 focus:ring-accent"
          />
          <input
            type="email"
            required
            placeholder="Adres e-mail"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="flex-1 px-4 py-2.5 rounded-xl bg-background border border-border placeholder-muted focus:outline-none focus:ring-2 focus:ring-accent"
          />
          <button
            type="submit"
            disabled={isLoading}
            className="px-5 py-2.5 rounded-xl font-medium bg-accent hover:bg-accent/90 disabled:opacity-60 text-accent-foreground transition-colors cursor-pointer whitespace-nowrap"
          >
            {isLoading ? "Zapisywanie..." : "Powiadom mnie"}
          </button>
        </form>
      </div>
    );
  }

  if (status.status === "waiting") {
    return (
      <div className={cardClass}>
        <h2 className="font-semibold mb-1">Jesteś na liście oczekujących</h2>
        <p className="text-sm text-muted mb-4">
          Twoje miejsce w kolejce: <span className="text-accent font-semibold">{status.position}</span>.
          Damy znać mailem, gdy zwolni się miejsce.
        </p>
        <button
          type="button"
          onClick={handleLeave}
          disabled={isLoading}
          className="px-4 py-2 rounded-xl font-medium bg-background border border-border hover:border-accent/50 transition-colors cursor-pointer disabled:opacity-60"
        >
          Wypisz mnie
        </button>
      </div>
    );
  }

  if (status.status === "offered") {
    const deadline = status.offerExpiresAt
      ? new Date(status.offerExpiresAt).toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })
      : null;
    return (
      <div className={cardClass}>
        <h2 className="font-semibold mb-1 text-accent">Zwolniło się dla Ciebie miejsce!</h2>
        <p className="text-sm text-muted mb-4">
          {deadline ? `Miejsce czeka na Ciebie do godz. ${deadline}.` : "Dokończ zakup, zanim miejsce wróci do puli."}
        </p>
        <div className="flex flex-col sm:flex-row gap-3">
          <a
            href={payUrl ?? "#"}
            aria-disabled={!payUrl}
            className="px-5 py-2.5 rounded-xl font-semibold bg-accent hover:bg-accent/90 text-accent-foreground transition-colors text-center"
          >
            {payUrl ? "Dokończ zakup" : "Wczytywanie..."}
          </a>
          <button
            type="button"
            onClick={handleLeave}
            disabled={isLoading}
            className="px-4 py-2 rounded-xl font-medium bg-background border border-border hover:border-accent/50 transition-colors cursor-pointer disabled:opacity-60"
          >
            Wypisz mnie
          </button>
        </div>
      </div>
    );
  }

  if (status.status === "done") {
    return (
      <div className={cardClass}>
        <h2 className="font-semibold mb-1 text-accent">Kupiłeś bilet!</h2>
        {status.reservationId && (
          <a href={`/reservations/${encodeURIComponent(status.reservationId)}`} className="text-sm text-accent underline">
            Zobacz bilet
          </a>
        )}
      </div>
    );
  }

  // missed / left
  return (
    <div className={cardClass}>
      <h2 className="font-semibold mb-1">
        {status.status === "missed" ? "Nie udało się dokończyć zakupu na czas" : "Wypisano Cię z listy"}
      </h2>
      <p className="text-sm text-muted mb-4">
        {status.status === "missed"
          ? "Miejsce wróciło do puli i trafiło do kolejnej osoby w kolejce. Możesz zapisać się ponownie."
          : "Możesz zapisać się ponownie w każdej chwili."}
      </p>
      <button
        type="button"
        onClick={resetAndRejoin}
        className="px-4 py-2 rounded-xl font-medium bg-accent hover:bg-accent/90 text-accent-foreground transition-colors cursor-pointer"
      >
        Zapisz się ponownie
      </button>
    </div>
  );
}
