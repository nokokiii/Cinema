# Cinema

Minimal setup guide for local development and Stripe sandbox payments.

## 1) Install and run

```bash
npm install
cp .env.sample .env.local
npm run dev
```

Open: http://localhost:3000

## 2) Required environment variables

Set these in `.env.local`:

```env
MONGODB_URI="mongodb+srv://<username>:<password>@<cluster-url>"
MONGODB_DB_NAME="cinema"
RESERVATION_TIMEOUT_MINUTES=15

STRIPE_SECRET_KEY="sk_test_..."
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY="pk_test_..."
STRIPE_WEBHOOK_SECRET="whsec_..."
STRIPE_TICKET_PRICE_MINOR=3000
STRIPE_CURRENCY="pln"
```

Notes:
- `STRIPE_TICKET_PRICE_MINOR=3000` means 30.00 in selected currency.
- Keep Stripe in **Test mode** for sandbox testing.

## 3) Stripe local webhook setup

Install Stripe CLI (once), then:

```bash
stripe login
stripe listen --forward-to localhost:3000/api/webhooks/stripe --events checkout.session.completed,payment_intent.succeeded,payment_intent.payment_failed
```

Copy the printed `whsec_...` and set it as `STRIPE_WEBHOOK_SECRET` in `.env.local`.
Restart `npm run dev` after changing env vars.

Optional test event:

```bash
stripe trigger checkout.session.completed
```

## 4) Test payment flow locally

1. Choose event and seat in the app.
2. Create reservation.
3. Click **Zapłać X zł**.
4. Pay with Stripe test card:
   - `4242 4242 4242 4242`
   - any future expiry
   - any CVC / ZIP
5. After success, webhook confirms purchase.

## 5) Vercel hosted setup (sandbox)

In Vercel project env vars set:
- `STRIPE_SECRET_KEY`
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_TICKET_PRICE_MINOR`
- `STRIPE_CURRENCY`
- MongoDB vars used by the app

In Stripe Dashboard (Test mode), create webhook endpoint:

```text
https://your-app.vercel.app/api/webhooks/stripe
```

Use `checkout.session.completed` at minimum.
Copy that endpoint's `whsec_...` into Vercel `STRIPE_WEBHOOK_SECRET`, then redeploy.

## 6) API endpoints used for payments

- `POST /api/reservations/:id/checkout`
- `POST /api/webhooks/stripe`
- `GET /api/reservations/:id` — `{ status, amount, expiresAt, code?, pointsUsed?, pointsEarned? }`

## 7) Loyalty points (Etap III)

```env
VOUCHERIFY_APPLICATION_ID=""
VOUCHERIFY_SECRET_KEY=""
VOUCHERIFY_CAMPAIGN_ID=""
RESEND_API_KEY=""
```

- Leave the three `VOUCHERIFY_*` vars unset (no sandbox account exists yet) and the app
  falls back to an in-memory/Mongo loyalty store with the same documented behaviour (1000
  welcome points, half-price redemption cap, 10 pts/PLN earned). Set all three once a real
  Voucherify sandbox + loyalty campaign exists — no other code changes needed. See
  `app/lib/loyalty.ts` for the assumptions baked into the real client (worth double-checking
  against the actual account once it exists).
- `RESEND_API_KEY` is a real, working sending-only key for this project. Without a verified
  domain, Resend only delivers from `onboarding@resend.dev` to the account owner's address
  and to published test addresses (`delivered@resend.dev`, `bounced@resend.dev`, `+label`
  works for distinct test customers). A failed send never blocks a purchase.
- `GET /api/loyalty?email=...` → `{ email, points }`.
- `POST /api/reservations/:id/checkout` accepts an optional `{ points }` body.


## 6) Etap V: partners (API, webhooks, MCP)

Partner documentation is served at `/docs`.

- Partner REST API: `/api/partner/v1` (events, reservations, confirm, webhooks).
- MCP server (Streamable HTTP): `/api/mcp` with the tools `search_events`, `get_seats`, `reserve_seat`, `get_reservation`.
- Auth for both: `Authorization: Bearer <key>`; limit 60 requests per minute per key, shared by API and MCP.

### Keys

Set `PARTNER_API_KEYS` (in `.env.local` and in Vercel) to the two test partners:

```env
PARTNER_API_KEYS="partner-a=<key-a>,partner-b=<key-b>"
```

Generate a key with `node -e "console.log('pk_'+require('crypto').randomBytes(24).toString('hex'))"`.
Without `PARTNER_API_KEYS`, local dev uses `pk_test_partner_a_local` and `pk_test_partner_b_local`;
production has no default keys.

### Quick check

```bash
curl http://localhost:3000/api/partner/v1/events -H "Authorization: Bearer pk_test_partner_a_local"

npx @modelcontextprotocol/inspector   # Streamable HTTP, http://localhost:3000/api/mcp, header Authorization: Bearer <key>
```

Webhooks can be tested with a https://webhook.site URL registered via `POST /api/partner/v1/webhooks`.

### Internal contract (how the cards connect)

- `app/lib/partner-service.ts` is the one reservation logic used by both the REST routes (Card A) and the MCP tools (Card C).
- `events-service` emits partner events from the single place each transition happens:
  `purchaseReservation` (first RESERVED -> PURCHASED, any path: partner confirm, Stripe webhook) -> `ticket.purchased`,
  `finalizeExpiredReservation` (winning call) -> `reservation.expired`. Events go to the `partnerEventDeliveries` outbox
  and are sent after the response, with retries.
- Expiry is read-triggered (as in Etap IV): partner/MCP traffic and `GET /api/events/:id` run a throttled sweep, and the
  daily cron (`/api/cron/advance-waitlists`) runs it too and retries pending webhook deliveries.
- The 60 req/min per-key limit is a sliding window stored in MongoDB (`partnerRateLimits`, one atomic update per
  request), so every Vercel instance counts against the same budget (`app/lib/partner-rate-limit.ts`).
- Webhook URLs are checked against private, loopback, link-local and IPv4-in-IPv6 ranges with `net.BlockList`, at
  registration and again before every delivery.
