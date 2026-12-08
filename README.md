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


## 8) Partner API, webhooks and MCP (Etap V)

Public documentation for partners lives at **`/docs`** (API, error codes, Idempotency-Key, events,
signature verification in Node.js, MCP setup). This section is the internal side.

- REST API under `/api/partner/v1` (`events`, `events/:id`, `reservations`, `reservations/:id`,
  `reservations/:id/confirm`, `webhooks`, `webhooks/:id`), MCP server at `/api/mcp`
  (`search_events`, `get_seats`, `reserve_seat`, `get_reservation`). Code: `app/lib/partner/*`.
- **Keys**: `PARTNER_API_KEYS="partner-a=pk_...,partner-b=pk_..."`. Generate a key with
  `node -e "console.log('pk_' + require('crypto').randomBytes(24).toString('hex'))"`.
  Keys live only in `.env` / Vercel env vars, never in the repo. Outside production, when the
  variable is empty, two local keys work: `pk_local_partner_a_dev_only`, `pk_local_partner_b_dev_only`.
- **Rate limit**: 60 req/min per key (sliding window), shared by API and MCP, stored in MongoDB
  (`partnerRateLimits`) so all serverless instances share it.
- **Idempotency**: `partnerIdempotencyKeys` (24 h TTL index).
- **Events**: emitted from the single RESERVED→PURCHASED and RESERVED→EXPIRED transitions in
  `events-service.ts`, queued in `partnerEventDeliveries` (one row per event × webhook), sent after
  the response with retries (10 s, 30 s, 2 min, 10 min, 1 h; 6 attempts). Expiry of partner
  reservations is detected by a throttled sweep on every partner request, a watcher for short
  holds (≤ 4 min, e.g. `RESERVATION_TIMEOUT_MINUTES=2`), and the daily cron.
- Optional: `PARTNER_DISPATCH_BUDGET_MS` (default 45000) - how long a background dispatch waits
  around to perform quick retries itself.

Local webhook testing: outside production `http://localhost:...` URLs are accepted, so any small
HTTP server can act as the receiver; in production only public `https` URLs are allowed
(e.g. webhook.site).
