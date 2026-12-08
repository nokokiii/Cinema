// Etap V: public documentation of the partner API, partner events (webhooks) and MCP server.
import type { Metadata } from "next";
import type { ReactNode } from "react";
import SiteHeader from "@/app/components/site-header";

export const metadata: Metadata = {
  title: "API dla partnerów - Kino Gwiazda",
  description: "Partner API, zdarzenia (webhooki) i serwer MCP Kina Gwiazda",
};

const BASE = "https://cinema-blue-gamma.vercel.app";

function Code({ children }: { children: string }) {
  return (
    <pre className="bg-surface border border-border rounded-xl p-4 overflow-x-auto text-[13px] leading-relaxed font-mono text-foreground/90">
      <code>{children.trim()}</code>
    </pre>
  );
}

function C({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[0.9em] text-accent">{children}</code>;
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-6 space-y-4">
      <h2 className="text-2xl font-semibold tracking-tight pt-4">
        <a href={`#${id}`} className="hover:text-accent transition-colors">
          {title}
        </a>
      </h2>
      {children}
    </section>
  );
}

function Endpoint({ method, path, children }: { method: string; path: string; children: ReactNode }) {
  return (
    <div className="space-y-3 border-l-2 border-border pl-5">
      <h3 className="font-mono text-base">
        <span className="text-accent font-semibold mr-2">{method}</span>
        {path}
      </h3>
      {children}
    </div>
  );
}

const ERRORS: [string, number, string][] = [
  ["unauthorized", 401, "Brak nagłówka Authorization albo nieznany klucz."],
  ["rate_limited", 429, "Przekroczono 60 żądań na minutę dla klucza (patrz Retry-After)."],
  ["validation_error", 400, "Niepoprawne ciało żądania, parametr lub Idempotency-Key."],
  ["event_not_found", 404, "Nie ma takiego seansu."],
  ["seat_invalid", 400, "Takie miejsce nie istnieje na tym seansie."],
  ["seat_taken", 409, "Miejsce jest już zarezerwowane lub sprzedane."],
  ["reservation_not_found", 404, "Nie ma takiej rezerwacji albo należy do innego klucza."],
  ["reservation_expired", 410, "Rezerwacja wygasła, miejsce wróciło do puli."],
  ["payment_required", 409, "Rezerwacji zrobionej przez MCP nie potwierdza się przez API - płaci klient (paymentUrl)."],
  ["idempotency_key_reused", 422, "Ten Idempotency-Key był już użyty z innym ciałem żądania."],
  ["idempotency_key_in_use", 409, "Żądanie z tym Idempotency-Key wciąż się wykonuje - ponów za chwilę."],
  ["webhook_not_found", 404, "Nie ma takiego webhooka albo należy do innego klucza."],
  ["webhook_limit_reached", 409, "Partner ma już 10 aktywnych webhooków."],
  ["not_found", 404, "Nieznana ścieżka API."],
  ["internal_error", 500, "Błąd po naszej stronie - można bezpiecznie ponowić (z tym samym Idempotency-Key)."],
];

export default function DocsPage() {
  return (
    <>
      <SiteHeader backHref="/" backLabel="Repertuar" />
      <main className="max-w-3xl w-full mx-auto px-6 py-12 space-y-10 text-[15px] leading-7 text-foreground/90">
        <header className="space-y-3">
          <p className="text-sm text-accent font-medium">Dla partnerów</p>
          <h1 className="text-4xl font-semibold tracking-tight text-foreground">API, zdarzenia i MCP</h1>
          <p className="text-muted">
            Partnerzy sprzedają bilety Kina Gwiazda u siebie: przeglądają seanse, rezerwują miejsce dla klienta
            i potwierdzają sprzedaż (bez Stripe - rozliczamy się co miesiąc). O sprzedaży i wygaśnięciu rezerwacji
            informujemy zdarzeniami wysyłanymi na Twój adres. Asystent AI może łączyć się z naszym serwerem MCP.
          </p>
          <nav className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {[
              ["auth", "Klucz i limity"],
              ["errors", "Błędy"],
              ["endpoints", "Endpointy"],
              ["idempotency", "Idempotency-Key"],
              ["events", "Zdarzenia"],
              ["signature", "Weryfikacja podpisu"],
              ["mcp", "Serwer MCP"],
            ].map(([id, label]) => (
              <a key={id} href={`#${id}`} className="text-muted hover:text-accent transition-colors">
                {label}
              </a>
            ))}
          </nav>
        </header>

        <Section id="auth" title="Klucz API i limity">
          <p>
            Każdy partner dostaje klucz API (dwa klucze testowe: <C>partner-a</C> i <C>partner-b</C>). Klucz wysyłasz w
            każdym żądaniu do API i do serwera MCP:
          </p>
          <Code>{`Authorization: Bearer <twój-klucz>`}</Code>
          <ul className="list-disc pl-6 space-y-1">
            <li>
              Adres bazowy API: <C>{`${BASE}/api/partner/v1`}</C>. Wszystkie ciała są w JSON.
            </li>
            <li>
              Limit: <strong>60 żądań na minutę na klucz</strong> (okno przesuwne), wspólny dla API i MCP. Każda
              odpowiedź ma nagłówki <C>X-RateLimit-Limit</C>, <C>X-RateLimit-Remaining</C>, <C>X-RateLimit-Reset</C>{" "}
              (unix, s). Po przekroczeniu dostajesz <C>429 rate_limited</C> z <C>Retry-After</C> (sekundy). Żądania ze
              złym kluczem nie zużywają limitu.
            </li>
            <li>
              Widzisz tylko swoje rezerwacje i webhooki. Cudze (i rezerwacje ze strony kina) wyglądają jak
              nieistniejące - <C>404</C>.
            </li>
          </ul>
        </Section>

        <Section id="errors" title="Odpowiedzi i błędy">
          <p>
            <C>2xx</C> - sukces. <C>4xx</C> - błąd po stronie wywołującego, zawsze w formacie poniżej. <C>5xx</C> -
            błąd serwera.
          </p>
          <Code>{`{ "error": { "code": "seat_taken", "message": "Seat is already reserved or sold" } }`}</Code>
          <p>
            Rozgałęziaj logikę po polu <C>code</C> (stałe), nie po <C>message</C>.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="text-left text-muted border-b border-border">
                  <th className="py-2 pr-4 font-medium">code</th>
                  <th className="py-2 pr-4 font-medium">HTTP</th>
                  <th className="py-2 font-medium">Kiedy</th>
                </tr>
              </thead>
              <tbody>
                {ERRORS.map(([code, status, when]) => (
                  <tr key={code} className="border-b border-border/60 align-top">
                    <td className="py-2 pr-4 font-mono text-accent whitespace-nowrap">{code}</td>
                    <td className="py-2 pr-4 font-mono">{status}</td>
                    <td className="py-2">{when}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>

        <Section id="endpoints" title="Endpointy">
          <Endpoint method="GET" path="/events">
            <p>Lista seansów - to samo co publiczne <C>GET /api/events</C>.</p>
            <Code>{`curl ${BASE}/api/partner/v1/events -H "Authorization: Bearer $KEY"`}</Code>
          </Endpoint>

          <Endpoint method="GET" path="/events/:id">
            <p>
              Seans z zajętymi miejscami - to samo co publiczne <C>GET /api/events/:id</C>:{" "}
              <C>{`{ event, takenSeats, soldOut }`}</C>. Wolne miejsca = <C>event.seats</C> minus <C>takenSeats</C>.
            </p>
          </Endpoint>

          <Endpoint method="POST" path="/reservations">
            <p>
              Rezerwuje jedno miejsce dla Twojego klienta. Miejsce jest trzymane do <C>expiresAt</C>; jeśli do tego
              czasu nie potwierdzisz sprzedaży, rezerwacja wygasa i dostajesz zdarzenie <C>reservation.expired</C>.
              Opcjonalny nagłówek <C>Idempotency-Key</C> - patrz niżej.
            </p>
            <Code>{`
curl -X POST ${BASE}/api/partner/v1/reservations \\
  -H "Authorization: Bearer $KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-81723" \\
  -d '{"eventId":"seans-2026-11-22-1915","seatId":"D7","customerName":"Anna Nowak","email":"anna@example.com"}'

201 Created
{ "reservationId": "4f0c2a8e-…", "expiresAt": "2026-12-08T18:15:00.000Z" }`}</Code>
            <p className="text-muted text-sm">
              Błędy: <C>validation_error</C>, <C>event_not_found</C>, <C>seat_invalid</C>, <C>seat_taken</C>.
            </p>
          </Endpoint>

          <Endpoint method="POST" path="/reservations/:id/confirm">
            <p>
              Potwierdza sprzedaż (pieniądze pobrał partner; bez Stripe, rozliczenie miesięczne) i zwraca kod biletu.
              Klient dostaje bilet e-mailem. Ponowne wywołanie zwraca ten sam kod. Po <C>expiresAt</C>:{" "}
              <C>410 reservation_expired</C>.
            </p>
            <Code>{`
curl -X POST ${BASE}/api/partner/v1/reservations/$RESERVATION_ID/confirm -H "Authorization: Bearer $KEY"

200 OK
{ "code": "TKT-D7-9A1F3C" }`}</Code>
          </Endpoint>

          <Endpoint method="GET" path="/reservations/:id">
            <p>
              Stan rezerwacji jak w Etapie II: <C>held</C> (czeka do <C>expiresAt</C>), <C>paid</C> (z{" "}
              <C>code</C>) albo <C>expired</C>.
            </p>
            <Code>{`{ "status": "paid", "expiresAt": "2026-12-08T18:15:00.000Z", "code": "TKT-D7-9A1F3C" }`}</Code>
          </Endpoint>

          <Endpoint method="POST" path="/webhooks">
            <p>
              Rejestruje adres, na który wysyłamy zdarzenia. Odpowiedź zawiera <C>secret</C> do weryfikacji podpisu -
              pokazujemy go tylko raz, zapisz go. Adres musi być publiczny i używać <C>https</C>. Możesz mieć kilka
              aktywnych adresów (do 10) - każde zdarzenie trafia na każdy z nich.
            </p>
            <Code>{`
curl -X POST ${BASE}/api/partner/v1/webhooks \\
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \\
  -d '{"url":"https://partner.example.com/kino/events"}'

201 Created
{ "webhookId": "wh_5c1e…", "secret": "whsec_9b2f…" }`}</Code>
          </Endpoint>

          <Endpoint method="DELETE" path="/webhooks/:id">
            <p>
              Wyłącza webhook: od tej chwili nic na niego nie wysyłamy (także niedostarczonych jeszcze zdarzeń).
              Ponowne wywołanie też zwraca 200.
            </p>
            <Code>{`{ "webhookId": "wh_5c1e…", "active": false }`}</Code>
          </Endpoint>
        </Section>

        <Section id="idempotency" title="Idempotency-Key">
          <p>
            Działa jak w Stripe. Jeśli nie wiesz, czy <C>POST /reservations</C> doszedł (timeout, zerwane połączenie),
            ponów go z tym samym kluczem - nie powstanie druga rezerwacja.
          </p>
          <ul className="list-disc pl-6 space-y-1">
            <li>Klucz: 1-255 drukowalnych znaków ASCII bez spacji, np. UUID albo numer zamówienia. Ważny 24 h.</li>
            <li>
              Ten sam klucz i to samo ciało → dostajesz dokładnie pierwszą odpowiedź (także błąd 4xx) z nagłówkiem{" "}
              <C>Idempotent-Replayed: true</C>.
            </li>
            <li>
              Ten sam klucz i inne ciało → <C>422 idempotency_key_reused</C>.
            </li>
            <li>
              Pierwsze żądanie wciąż trwa → <C>409 idempotency_key_in_use</C>, ponów za chwilę.
            </li>
            <li>Odpowiedzi 5xx nie są zapamiętywane - ponowienie wykona się naprawdę.</li>
            <li>Klucze są osobne dla każdego partnera.</li>
          </ul>
        </Section>

        <Section id="events" title="Zdarzenia (webhooki)">
          <p>
            Wysyłamy je dla rezerwacji zrobionych Twoim kluczem - przez API i przez MCP (gdy klient opłaci miejsce
            zarezerwowane przez asystenta AI, dostajesz <C>ticket.purchased</C>).
          </p>
          <ul className="list-disc pl-6 space-y-1">
            <li>
              <C>ticket.purchased</C> - bilet sprzedany (potwierdzenie przez API albo płatność klienta pod{" "}
              <C>paymentUrl</C>).
            </li>
            <li>
              <C>reservation.expired</C> - rezerwacja wygasła bez zakupu, miejsce wróciło do puli. Może przyjść kilka
              sekund po <C>expiresAt</C> (przy dłuższych rezerwacjach - przy najbliższym żądaniu do API); o tym, czy
              rezerwacja jest jeszcze ważna, decyduje <C>expiresAt</C>.
            </li>
          </ul>
          <p>
            Żądanie <C>POST</C> na Twój adres:
          </p>
          <Code>{`
POST /kino/events HTTP/1.1
Content-Type: application/json
X-Timestamp: 1796755200
X-Signature: 5d41402abc4b2a76b9719d911017c592…
X-Event-Id: evt_2b9c0f…
X-Event-Type: ticket.purchased

{
  "id": "evt_2b9c0f…",
  "type": "ticket.purchased",
  "createdAt": "2026-12-08T18:03:12.512Z",
  "data": {
    "reservationId": "4f0c2a8e-…",
    "eventId": "seans-2026-11-22-1915",
    "seatId": "D7",
    "status": "paid",
    "expiresAt": "2026-12-08T18:15:00.000Z",
    "channel": "api",
    "code": "TKT-D7-9A1F3C"
  }
}`}</Code>
          <p>
            W <C>reservation.expired</C> <C>data.status</C> to <C>expired</C> i nie ma <C>code</C>.{" "}
            <C>data.channel</C> to <C>api</C> albo <C>mcp</C>.
          </p>
          <ul className="list-disc pl-6 space-y-1">
            <li>
              Odpowiedz dowolnym <strong>2xx</strong> w ciągu 5 s. Przekierowania (3xx) i inne kody traktujemy jak
              błąd.
            </li>
            <li>
              Przy błędzie ponawiamy to samo zdarzenie (to samo <C>id</C> i ciało, nowy <C>X-Timestamp</C>) po 10 s,
              30 s, 2 min, 10 min i 1 h - łącznie 6 prób.
            </li>
            <li>
              Dostarczamy <strong>co najmniej raz</strong>: to samo zdarzenie może przyjść ponownie. Odrzucaj duplikaty
              po <C>id</C>.
            </li>
            <li>Kolejność zdarzeń nie jest gwarantowana - porównuj z <C>createdAt</C> albo pobierz stan przez API.</li>
          </ul>
        </Section>

        <Section id="signature" title="Weryfikacja podpisu">
          <p>
            <C>X-Signature</C> to hex HMAC-SHA256 z tekstu <C>{"`${X-Timestamp}.${surowe ciało}`"}</C>, kluczem jest{" "}
            <C>secret</C> z rejestracji webhooka (cały napis, razem z <C>whsec_</C>). Liczysz go z surowych bajtów
            ciała - przed parsowaniem JSON. Odrzucaj żądania z <C>X-Timestamp</C> starszym niż 5 minut (ochrona przed
            powtórzeniem).
          </p>
          <Code>{`
// Node.js 20+, Express
import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

const app = express();
const SECRET = process.env.KINO_WEBHOOK_SECRET; // "whsec_…"
const seen = new Set(); // w produkcji: baza danych

app.post("/kino/events", express.raw({ type: "application/json" }), (req, res) => {
  const timestamp = req.get("X-Timestamp") ?? "";
  const signature = req.get("X-Signature") ?? "";
  const body = req.body.toString("utf8");

  const expected = createHmac("sha256", SECRET).update(\`\${timestamp}.\${body}\`).digest("hex");
  const valid =
    signature.length === expected.length &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300;
  if (!valid || !fresh) return res.sendStatus(400);

  const event = JSON.parse(body);
  if (seen.has(event.id)) return res.sendStatus(200); // duplikat
  seen.add(event.id);

  if (event.type === "ticket.purchased") { /* wydaj bilet event.data.code */ }
  if (event.type === "reservation.expired") { /* zwolnij koszyk klienta */ }
  res.sendStatus(200);
});

app.listen(3000);`}</Code>
          <p className="text-muted text-sm">
            Do testów możesz zarejestrować adres z webhook.site i podejrzeć tam nagłówki i ciało.
          </p>
        </Section>

        <Section id="mcp" title="Serwer MCP dla asystentów AI">
          <p>
            Asystent AI łączy się z <C>{`${BASE}/api/mcp`}</C> (transport Streamable HTTP) z tym samym nagłówkiem{" "}
            <C>Authorization: Bearer &lt;klucz&gt;</C> i tym samym limitem 60/min. Asystent może szukać seansów,
            sprawdzać miejsca i rezerwować, ale <strong>nie może płacić</strong> - dostaje <C>paymentUrl</C>, który
            przekazuje klientowi. Gdy klient zapłaci, dostajesz <C>ticket.purchased</C>.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="text-left text-muted border-b border-border">
                  <th className="py-2 pr-4 font-medium">Narzędzie</th>
                  <th className="py-2 pr-4 font-medium">Wejście</th>
                  <th className="py-2 font-medium">Wynik</th>
                </tr>
              </thead>
              <tbody className="align-top">
                <tr className="border-b border-border/60">
                  <td className="py-2 pr-4 font-mono text-accent">search_events</td>
                  <td className="py-2 pr-4 font-mono">query?, date? (YYYY-MM-DD)</td>
                  <td className="py-2">seanse z eventId, godziną, ceną i liczbą wolnych miejsc</td>
                </tr>
                <tr className="border-b border-border/60">
                  <td className="py-2 pr-4 font-mono text-accent">get_seats</td>
                  <td className="py-2 pr-4 font-mono">eventId</td>
                  <td className="py-2">freeSeatIds, takenSeatIds, soldOut</td>
                </tr>
                <tr className="border-b border-border/60">
                  <td className="py-2 pr-4 font-mono text-accent">reserve_seat</td>
                  <td className="py-2 pr-4 font-mono">eventId, seatId, customerName, email</td>
                  <td className="py-2 font-mono">reservationId, expiresAt, paymentUrl</td>
                </tr>
                <tr className="border-b border-border/60">
                  <td className="py-2 pr-4 font-mono text-accent">get_reservation</td>
                  <td className="py-2 pr-4 font-mono">reservationId</td>
                  <td className="py-2 font-mono">status, expiresAt, code?</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            Błędy narzędzi wracają jako wynik z <C>isError: true</C> i tym samym JSON-em <C>{`{ error: { code, message } }`}</C>{" "}
            co w API. Rezerwacji z MCP nie potwierdza się przez <C>/confirm</C> (<C>409 payment_required</C>).
          </p>
          <p className="font-medium text-foreground">MCP Inspector</p>
          <Code>{`
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP, URL: ${BASE}/api/mcp
# Authentication → Bearer Token: <klucz>`}</Code>
          <p className="font-medium text-foreground">Claude Code</p>
          <Code>{`claude mcp add --transport http kino-gwiazda ${BASE}/api/mcp --header "Authorization: Bearer $KEY"`}</Code>
        </Section>
      </main>
    </>
  );
}
