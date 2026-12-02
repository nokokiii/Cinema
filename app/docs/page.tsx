// /docs - Etap V: partner documentation (Karta A: API, Karta B: zdarzenia, Karta C: MCP).
// Static page; everything described here is the contract partners integrate against once.
import type { Metadata } from "next";
import type { ReactNode } from "react";
import SiteHeader from "@/app/components/site-header";

export const metadata: Metadata = {
  title: "Dokumentacja API dla partnerów - Kino Gwiazda",
  description: "API partnerskie, powiadomienia (webhooki) i serwer MCP Kina Gwiazda",
};

const BASE = "https://<twoja-domena>";

function Code({ children }: { children: string }) {
  return (
    <pre className="bg-surface border border-border rounded-xl p-4 text-sm font-mono overflow-x-auto leading-relaxed whitespace-pre">
      {children.trim()}
    </pre>
  );
}

function C({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[0.9em] text-accent">{children}</code>;
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-8 space-y-4">
      <h2 className="text-2xl font-semibold tracking-tight pt-6 border-t border-border">{title}</h2>
      {children}
    </section>
  );
}

function Endpoint({ method, path, children }: { method: string; path: string; children: ReactNode }) {
  return (
    <div className="space-y-3">
      <h3 className="text-lg font-semibold font-mono break-all">
        <span className="text-accent">{method}</span> {path}
      </h3>
      {children}
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto border border-border rounded-xl">
      <table className="w-full text-sm">
        <thead className="bg-surface text-left">
          <tr>
            {head.map((h) => (
              <th key={h} className="px-4 py-2 font-medium text-muted">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-border align-top">
              {row.map((cell, j) => (
                <td key={j} className="px-4 py-2">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TOC = [
  ["start", "Szybki start"],
  ["auth", "Klucz API i limity"],
  ["errors", "Błędy"],
  ["events", "Wydarzenia"],
  ["reservations", "Rezerwacje"],
  ["idempotency", "Idempotency-Key"],
  ["webhooks", "Powiadomienia (webhooki)"],
  ["signature", "Sprawdzanie podpisu"],
  ["mcp", "Asystent AI (MCP)"],
] as const;

export default function DocsPage() {
  return (
    <div className="min-h-screen">
      <SiteHeader backHref="/" backLabel="Repertuar" />
      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-10 space-y-8 leading-relaxed">
        <div className="space-y-3">
          <p className="text-sm text-accent font-medium">Dla partnerów</p>
          <h1 className="text-4xl font-semibold tracking-tight">Dokumentacja API</h1>
          <p className="text-muted">
            Sprzedawaj bilety Kina Gwiazda u siebie: przeglądaj seanse, rezerwuj miejsca dla swoich klientów i
            potwierdzaj sprzedaż. Za bilety sprzedane przez partnera rozliczamy się raz w miesiącu, więc przy
            sprzedaży przez API nie ma płatności Stripe. Asystenci AI łączą się przez serwer MCP.
          </p>
        </div>

        <nav className="bg-surface border border-border rounded-xl p-4">
          <ol className="grid sm:grid-cols-3 gap-x-6 gap-y-1 text-sm list-decimal list-inside">
            {TOC.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`} className="hover:text-accent transition-colors">
                  {label}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <Section id="start" title="Szybki start">
          <p>Pełna sprzedaż to trzy wywołania: wybór seansu, rezerwacja miejsca, potwierdzenie.</p>
          <Code>{`
curl ${BASE}/api/partner/v1/events \\
  -H "Authorization: Bearer $PARTNER_KEY"

curl -X POST ${BASE}/api/partner/v1/reservations \\
  -H "Authorization: Bearer $PARTNER_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: 7f9c1c2e-order-1042" \\
  -d '{"eventId":"seans-2026-12-04-1900","seatId":"A5","customerName":"Jan Kowalski","email":"jan@example.com"}'
# 201 {"reservationId":"3b1f…","expiresAt":"2026-12-04T17:15:00.000Z"}

curl -X POST ${BASE}/api/partner/v1/reservations/3b1f…/confirm \\
  -H "Authorization: Bearer $PARTNER_KEY"
# 200 {"code":"TKT-A5-9F3A21"}
`}</Code>
        </Section>

        <Section id="auth" title="Klucz API i limity">
          <ul className="list-disc pl-6 space-y-2">
            <li>
              Każde żądanie (API i MCP) wysyłasz z nagłówkiem <C>Authorization: Bearer &lt;klucz&gt;</C>. Brak lub
              błędny klucz: <C>401 unauthorized</C>.
            </li>
            <li>
              Limit: <strong>60 żądań na minutę na klucz</strong>, wspólny dla API i MCP. Po przekroczeniu:{" "}
              <C>429 rate_limited</C> z nagłówkami <C>Retry-After</C> (sekundy), <C>X-RateLimit-Limit</C>,{" "}
              <C>X-RateLimit-Remaining</C>, <C>X-RateLimit-Reset</C> (unix).
            </li>
            <li>
              Partner widzi tylko swoje rezerwacje. Rezerwacja innego partnera zwraca <C>404 reservation_not_found</C>,
              tak samo jak nieistniejąca.
            </li>
            <li>Wszystkie czasy są w ISO 8601 (UTC). Ceny w groszach (3200 = 32,00 zł).</li>
          </ul>
        </Section>

        <Section id="errors" title="Błędy">
          <p>
            <C>2xx</C> to sukces, <C>4xx</C> to odmowa, <C>5xx</C> to błąd serwera (można ponowić). Odmowa ma
            zawsze ciało:
          </p>
          <Code>{`{ "error": { "code": "seat_taken", "message": "Seat is already reserved or sold" } }`}</Code>
          <Table
            head={["HTTP", "code", "Kiedy"]}
            rows={[
              ["400", <C key="c">invalid_json</C>, "Ciało nie jest poprawnym JSON-em"],
              ["400", <C key="c">validation_error</C>, "Brak pola, zły format, nieznane pole, zły URL webhooka"],
              ["400", <C key="c">seat_invalid</C>, "Takiego miejsca nie ma na tym seansie"],
              ["401", <C key="c">unauthorized</C>, "Brak lub błędny klucz"],
              ["404", <C key="c">event_not_found</C>, "Nie ma takiego seansu"],
              ["404", <C key="c">reservation_not_found</C>, "Nie ma takiej rezerwacji albo należy do kogoś innego"],
              ["404", <C key="c">webhook_not_found</C>, "Nie ma takiego webhooka albo należy do kogoś innego"],
              ["409", <C key="c">seat_taken</C>, "Miejsce jest już zarezerwowane lub sprzedane"],
              ["409", <C key="c">payment_required</C>, "Rezerwacji z MCP nie można potwierdzić bez płatności"],
              ["409", <C key="c">idempotency_key_in_use</C>, "Żądanie z tym kluczem jeszcze trwa"],
              ["410", <C key="c">reservation_expired</C>, "Rezerwacja wygasła, miejsce wróciło do puli"],
              ["422", <C key="c">idempotency_key_reused</C>, "Ten Idempotency-Key był użyty z innym ciałem"],
              ["429", <C key="c">rate_limited</C>, "Przekroczony limit 60 żądań na minutę"],
              ["500", <C key="c">internal_error</C>, "Błąd po naszej stronie"],
            ]}
          />
        </Section>

        <Section id="events" title="Wydarzenia">
          <Endpoint method="GET" path="/api/partner/v1/events">
            <p>Lista seansów, to samo co publiczne <C>GET /api/events</C>.</p>
            <Code>{`
[
  {
    "_id": "seans-2026-12-04-1900",
    "title": "Kosmiczna podróż",
    "startsAt": "2026-12-04T18:00:00.000Z",
    "hall": "Sala 1",
    "seats": ["A1", "A2", "…", "H10"],
    "description": "…",
    "durationMinutes": 169,
    "genre": "Sci-Fi / Przygodowy",
    "priceMinor": 3200
  }
]
`}</Code>
          </Endpoint>
          <Endpoint method="GET" path="/api/partner/v1/events/:id">
            <p>
              Szczegóły seansu i zajęte miejsca, to samo co publiczne <C>GET /api/events/:id</C>. Wolne miejsca to{" "}
              <C>event.seats</C> bez <C>takenSeats</C>.
            </p>
            <Code>{`{ "event": { "_id": "seans-2026-12-04-1900", "…": "…" }, "takenSeats": ["A1", "C4"], "soldOut": false }`}</Code>
          </Endpoint>
        </Section>

        <Section id="reservations" title="Rezerwacje">
          <Endpoint method="POST" path="/api/partner/v1/reservations">
            <p>
              Rezerwuje jedno miejsce dla klienta. Miejsce jest trzymane do <C>expiresAt</C> (15 minut). W tym czasie
              potwierdź sprzedaż, inaczej rezerwacja wygaśnie i miejsce wróci do puli.
            </p>
            <Code>{`
POST /api/partner/v1/reservations
Authorization: Bearer <klucz>
Content-Type: application/json
Idempotency-Key: <opcjonalny, np. id zamówienia>

{ "eventId": "seans-2026-12-04-1900", "seatId": "A5", "customerName": "Jan Kowalski", "email": "jan@example.com" }

201 Created
{ "reservationId": "3b1f6c1e-0c55-4a57-9a39-0d4c3b1d2e7f", "expiresAt": "2026-12-04T17:15:00.000Z" }
`}</Code>
            <p className="text-sm text-muted">
              Wszystkie cztery pola są wymagane; inne pola są odrzucane (<C>validation_error</C>). <C>seatId</C> ma
              postać rząd + numer, np. <C>A5</C>.
            </p>
          </Endpoint>

          <Endpoint method="POST" path="/api/partner/v1/reservations/:id/confirm">
            <p>
              Potwierdza sprzedaż (bez płatności, rozliczenie miesięczne) i zwraca kod biletu. Ponowne wywołanie
              zwraca ten sam kod. Po wygaśnięciu rezerwacji: <C>410 reservation_expired</C>.
            </p>
            <Code>{`200 OK
{ "code": "TKT-A5-9F3A21" }`}</Code>
          </Endpoint>

          <Endpoint method="GET" path="/api/partner/v1/reservations/:id">
            <p>Stan rezerwacji. <C>code</C> pojawia się tylko, gdy bilet jest sprzedany.</p>
            <Table
              head={["status", "Znaczenie"]}
              rows={[
                [<C key="s">held</C>, "Miejsce trzymane, czeka na potwierdzenie lub płatność"],
                [<C key="s">paid</C>, "Bilet sprzedany; jest code"],
                [<C key="s">expired</C>, "Rezerwacja wygasła, miejsce wróciło do puli"],
              ]}
            />
            <Code>{`{ "status": "paid", "expiresAt": "2026-12-04T17:15:00.000Z", "code": "TKT-A5-9F3A21" }`}</Code>
          </Endpoint>
        </Section>

        <Section id="idempotency" title="Idempotency-Key">
          <p>
            <C>POST /api/partner/v1/reservations</C> przyjmuje opcjonalny nagłówek <C>Idempotency-Key</C> i działa jak w
            API Stripe&apos;a. Dzięki temu bezpiecznie ponowisz żądanie po zerwanym połączeniu.
          </p>
          <ul className="list-disc pl-6 space-y-2">
            <li>Ten sam klucz i to samo ciało: dostajesz zapisaną odpowiedź (ten sam status i ciało, nagłówek <C>Idempotent-Replayed: true</C>). Drugie miejsce nie jest rezerwowane.</li>
            <li>Ten sam klucz i inne ciało: <C>422 idempotency_key_reused</C>.</li>
            <li>Ten sam klucz, gdy pierwsze żądanie jeszcze trwa: <C>409 idempotency_key_in_use</C>.</li>
            <li>Zapisujemy też odmowy 4xx. Błędów 5xx nie zapisujemy, więc po nich możesz ponowić z tym samym kluczem.</li>
            <li>Klucze są osobne dla każdego partnera i ważne 24 godziny. Do 255 znaków ASCII; polecamy UUID lub id zamówienia.</li>
          </ul>
        </Section>

        <Section id="webhooks" title="Powiadomienia (webhooki)">
          <p>Podaj adres, na który wyślemy informacje o Twoich rezerwacjach: bilet sprzedany, rezerwacja wygasła.</p>
          <Endpoint method="POST" path="/api/partner/v1/webhooks">
            <Code>{`
POST /api/partner/v1/webhooks
{ "url": "https://partner.example.com/kino/webhook" }

201 Created
{ "webhookId": "wh_5c0d2b8f9e1a7c3d4b6e8f01", "secret": "whsec_…" }
`}</Code>
            <p className="text-sm text-muted">
              <C>secret</C> pokazujemy tylko raz, zapisz go. Adres musi być publiczny i używać <C>https://</C>. Możesz
              zarejestrować kilka adresów; każdy dostaje każde zdarzenie.
            </p>
          </Endpoint>
          <Endpoint method="DELETE" path="/api/partner/v1/webhooks/:id">
            <p>Wyłącza wysyłanie na ten adres (także ponowień, które jeszcze czekają).</p>
            <Code>{`200 OK
{ "webhookId": "wh_5c0d2b8f9e1a7c3d4b6e8f01", "active": false }`}</Code>
          </Endpoint>

          <h3 className="text-lg font-semibold">Zdarzenie</h3>
          <p>
            Wysyłamy <C>POST</C> z <C>Content-Type: application/json</C> i nagłówkami <C>X-Timestamp</C>,{" "}
            <C>X-Signature</C> (oraz pomocniczo <C>X-Event-Id</C>). Odpowiedz dowolnym <C>2xx</C>, gdy przyjmiesz
            zdarzenie.
          </p>
          <Code>{`
{
  "id": "evt_8c1d4e0b7a9f2c3e5d6a1b0c",
  "type": "ticket.purchased",
  "createdAt": "2026-12-04T17:03:12.512Z",
  "data": {
    "reservationId": "3b1f6c1e-0c55-4a57-9a39-0d4c3b1d2e7f",
    "eventId": "seans-2026-12-04-1900",
    "seatId": "A5",
    "status": "paid",
    "expiresAt": "2026-12-04T17:15:00.000Z",
    "code": "TKT-A5-9F3A21"
  }
}
`}</Code>
          <Table
            head={["type", "Kiedy"]}
            rows={[
              [
                <C key="t">ticket.purchased</C>,
                "Bilet sprzedany: potwierdziłeś rezerwację przez API albo użytkownik zapłacił za miejsce zarezerwowane przez asystenta AI. data zawiera code.",
              ],
              [
                <C key="t">reservation.expired</C>,
                "Rezerwacja wygasła bez sprzedaży; miejsce wróciło do puli. data.status to expired.",
              ],
            ]}
          />
          <ul className="list-disc pl-6 space-y-2">
            <li>
              Dostajesz zdarzenia tylko o rezerwacjach założonych Twoim kluczem, także przez MCP.
            </li>
            <li>
              Gdy nie odpowiesz <C>2xx</C> w ciągu 5 sekund, ponawiamy z rosnącym odstępem: po ok. 2 s i 10 s, potem
              najwcześniej po 1 min, 10 min i 1 h (razem 6 prób). Przekierowań nie śledzimy.
            </li>
            <li>
              Ponowienie ma to samo <C>id</C> i to samo ciało. Zdarzenie może więc przyjść więcej niż raz: odrzucaj
              duplikaty po <C>id</C>.
            </li>
            <li>
              Kolejność nie jest gwarantowana. <C>reservation.expired</C> może przyjść chwilę po <C>expiresAt</C>; o
              tym, czy rezerwacja jest ważna, decyduje <C>expiresAt</C> i <C>GET /api/partner/v1/reservations/:id</C>.
            </li>
          </ul>
        </Section>

        <Section id="signature" title="Sprawdzanie podpisu">
          <p>
            <C>X-Signature</C> to HMAC-SHA256 z tekstu <C>&lt;X-Timestamp&gt;.&lt;surowe ciało&gt;</C>, kluczem jest{" "}
            <C>secret</C> webhooka, zapisany szesnastkowo (małe litery). <C>X-Timestamp</C> to czas wysłania w sekundach
            unix. To ten sam schemat, którym Stripe podpisuje swoje zdarzenia.
          </p>
          <ol className="list-decimal pl-6 space-y-2">
            <li>Weź ciało dokładnie tak, jak przyszło (bajty, przed parsowaniem JSON).</li>
            <li>Policz HMAC i porównaj z <C>X-Signature</C> w stałym czasie.</li>
            <li>Odrzuć zdarzenia z <C>X-Timestamp</C> starszym niż 5 minut (ochrona przed powtórzeniem).</li>
            <li>Odrzuć duplikaty po <C>id</C>.</li>
          </ol>
          <Code>{`
// Node.js (Express)
import crypto from "node:crypto";
import express from "express";

const app = express();
const SECRET = process.env.KINO_WEBHOOK_SECRET; // whsec_…

app.post("/kino/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const timestamp = req.header("X-Timestamp");
  const signature = req.header("X-Signature") ?? "";
  const body = req.body.toString("utf8");

  const expected = crypto.createHmac("sha256", SECRET).update(\`\${timestamp}.\${body}\`).digest("hex");
  const valid =
    signature.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  if (!valid || !fresh) return res.status(400).send("invalid signature");

  const event = JSON.parse(body);
  // if (alreadyProcessed(event.id)) return res.sendStatus(200);
  // handle event.type: "ticket.purchased" | "reservation.expired"
  res.sendStatus(200);
});
`}</Code>
          <Code>{`
# Python
import hmac, hashlib, time

def verify(secret: str, timestamp: str, body: bytes, signature: str) -> bool:
    expected = hmac.new(secret.encode(), f"{timestamp}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature) and abs(time.time() - int(timestamp)) < 300
`}</Code>
          <p className="text-sm text-muted">
            Do testów zarejestruj adres z <a className="underline" href="https://webhook.site">webhook.site</a> i
            zobacz przychodzące zdarzenia na żywo.
          </p>
        </Section>

        <Section id="mcp" title="Asystent AI (MCP)">
          <p>
            Serwer MCP (Streamable HTTP) działa pod <C>{`${BASE}/api/mcp`}</C>. Uwierzytelnienie i limit są te same co w
            API: <C>Authorization: Bearer &lt;klucz&gt;</C>, 60 żądań na minutę na klucz. Asystent może szukać seansów,
            sprawdzać miejsca i rezerwować, ale nie może płacić: dostaje <C>paymentUrl</C>, który przekazuje
            użytkownikowi.
          </p>
          <Table
            head={["Narzędzie", "Argumenty", "Zwraca"]}
            rows={[
              [
                <C key="n">search_events</C>,
                "query?, date? (YYYY-MM-DD), dateFrom?, dateTo?, onlyAvailable?",
                "events[]: eventId, title, startsAt, date, hall, genre, priceMinor, freeSeatCount, soldOut",
              ],
              [<C key="n">get_seats</C>, "eventId", "freeSeats[], takenSeats[], soldOut, startsAt, hall, priceMinor"],
              [
                <C key="n">reserve_seat</C>,
                "eventId, seatId, customerName, email",
                "reservationId, expiresAt, paymentUrl",
              ],
              [<C key="n">get_reservation</C>, "reservationId", "status (held / paid / expired), expiresAt, code?"],
            ]}
          />
          <ul className="list-disc pl-6 space-y-2">
            <li>
              Daty w <C>search_events</C> to dni kalendarzowe w strefie kina (Europe/Warsaw).
            </li>
            <li>
              Rezerwacji z MCP nie da się potwierdzić przez <C>/confirm</C> (<C>409 payment_required</C>). Gdy
              użytkownik zapłaci przez <C>paymentUrl</C>, dostajesz <C>ticket.purchased</C> na swój webhook.
            </li>
            <li>
              Błąd narzędzia to wynik z <C>isError: true</C> i ciałem <C>{`{ "error": { "code", "message" } }`}</C> z
              tymi samymi kodami co w API.
            </li>
          </ul>
          <h3 className="text-lg font-semibold">Podłączenie</h3>
          <Code>{`
# MCP Inspector
npx @modelcontextprotocol/inspector
#   Transport: Streamable HTTP
#   URL:       ${BASE}/api/mcp
#   Header:    Authorization: Bearer <klucz>

# Claude Code
claude mcp add --transport http kino ${BASE}/api/mcp --header "Authorization: Bearer <klucz>"
`}</Code>
        </Section>
      </main>
    </div>
  );
}
