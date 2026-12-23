# Billing, Premium and ads

NutriX Premium costs **₹29 a month or ₹249 a year** (prices include GST once NutriX is
GST-registered; see [Receipts and GST](#receipts-and-gst)). It can be bought in two places:

| Where           | How                                | Status                                                                                   |
| --------------- | ---------------------------------- | ---------------------------------------------------------------------------------------- |
| Website         | Razorpay Subscriptions (UPI, card) | Working end to end in **test mode**                                                      |
| Android app     | Google Play Billing                | Code complete; endpoints answer `503` until a Play service account is configured         |
| Support / admin | Entitlement grants                 | Service methods (`billing.grant`, `billing.revokeGrant`); the admin UI comes in Phase 10 |

Every source feeds one **entitlement**. Clients never decide who is Premium: they ask
`GET /v1/billing/entitlement` (or read `entitlement` on `GET /v1/me`).

## Endpoints

| Method | Path                                    | Auth         | Notes                                                                                          |
| ------ | --------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| GET    | `/v1/billing/plans`                     | none         | Plans, prices, per-provider availability, en/hi benefits. Cached 5 min                         |
| GET    | `/v1/billing/entitlement`               | bearer       | Tier, source, status, period end, grace, features, `playAccountId`, `pendingCheckout`          |
| POST   | `/v1/billing/razorpay/subscriptions`    | bearer + key | `{planId}` → Razorpay Checkout options. `Idempotency-Key` required. 20/h                       |
| POST   | `/v1/billing/razorpay/verify`           | bearer       | Checkout success handler fields → entitlement                                                  |
| POST   | `/v1/billing/razorpay/cancel`           | bearer       | Stops renewal at the end of the paid period → entitlement                                      |
| POST   | `/v1/billing/play/purchases`            | bearer       | `{productId, purchaseToken}` from the Play Billing client → entitlement. `503` if unconfigured |
| GET    | `/v1/billing/payments`                  | bearer       | Payment history, newest first                                                                  |
| GET    | `/v1/billing/payments/{id}/receipt.pdf` | bearer       | Receipt PDF (Razorpay payments; `Accept-Language` en/hi)                                       |
| GET    | `/v1/ads/config`                        | optional     | Whether to show ads, placements, unit ids, frequency caps                                      |
| POST   | `/v1/webhooks/razorpay`                 | HMAC         | Razorpay webhook (raw-body signature)                                                          |
| POST   | `/v1/webhooks/play-rtdn`                | Pub/Sub OIDC | Google Play Real-time Developer Notifications                                                  |
| GET    | `/v1/webhooks/admob-ssv`                | ECDSA        | AdMob rewarded-ad server-side verification (ignored while rewarded ads are off)                |

### Entitlement response

```json
{
  "tier": "premium",
  "source": "razorpay",
  "status": "active",
  "planId": "premium_monthly",
  "currentPeriodEnd": "2027-01-30T10:00:00.000Z",
  "cancelAtPeriodEnd": false,
  "graceUntil": null,
  "features": {
    "adFree": true,
    "aiCoachDailyMessages": 30,
    "aiCoachMonthlyMessages": 400,
    "aiMealPlansPerWeek": 4,
    "aiWorkoutPlansPerWeek": 1,
    "weeklyAiAnalysis": true
  },
  "playAccountId": "<64 hex chars>",
  "pendingCheckout": null
}
```

- `tier`: `free` | `premium`. `source`: `razorpay` | `play` | `grant` | `null`.
- `status`: `active` | `grace` | `on_hold` | `paused` | `cancelled` (still paid up, not renewing) |
  `expired` | `null`. On `free`, it still reports the latest subscription's state, so the app can
  say "payment failed: fix it in Google Play" for `on_hold`.
- `playAccountId`: pass it as `obfuscatedAccountId` when launching the Play billing flow. It is an
  HMAC of the user id, so it identifies nobody outside NutriX, and it lets the backend refuse a
  purchase token reported by a different account.
- `pendingCheckout`: `{subscriptionId, planId, createdAt}` while a web checkout is open but unpaid,
  otherwise `null`. While it is set, each `GET` re-checks Razorpay (at most every 15 s) so the
  page flips to Premium even if the webhook is slow or missing.

`GET /v1/me` carries the short form: `entitlement: {tier, status, planId, currentPeriodEnd,
cancelAtPeriodEnd}`.

### Errors

| Code                     | Status | When                                                                    |
| ------------------------ | ------ | ----------------------------------------------------------------------- |
| `ALREADY_SUBSCRIBED`     | 409    | Starting a web checkout while Premium from any paid source              |
| `PURCHASE_IN_USE`        | 409    | A Play purchase token already linked to (or bought for) another account |
| `INVALID_SIGNATURE`      | 400    | Checkout or webhook signature does not match                            |
| `PAYMENT_PROVIDER_ERROR` | 502    | Razorpay or Google failed; nothing was charged by NutriX. Retry         |
| `SERVICE_UNAVAILABLE`    | 503    | The provider is not configured on this server                           |

## Web checkout (Razorpay)

1. The website calls `POST /v1/billing/razorpay/subscriptions {planId}` with an
   `Idempotency-Key`. A still-unpaid subscription from the last 23 hours is reused, so double
   clicks never create two. Unpaid subscriptions expire after 24 hours on Razorpay's side.
2. It opens Razorpay Checkout with the returned `keyId`, `subscriptionId`, `name`,
   `description`, `prefill` and `notes`.
3. On success it posts `razorpay_payment_id`, `razorpay_subscription_id` and `razorpay_signature`
   to `/verify`. The backend checks `HMAC_SHA256(payment_id|subscription_id, key_secret)` in
   constant time, checks the subscription belongs to the caller (`404` otherwise), then **fetches
   the subscription and its invoices from Razorpay** and stores what Razorpay says. The signature
   alone never grants Premium.
4. Cancel stops renewal at the end of the paid period; access continues until then.

### State machine

Razorpay status is always read with a fresh fetch, so webhook order, duplicates and replays
cannot move a subscription into a wrong state.

| Razorpay        | NutriX                                      | Premium?                         |
| --------------- | ------------------------------------------- | -------------------------------- |
| `created`       | `pending`                                   | no                               |
| `authenticated` | `active` once the first charge is captured  | yes after capture                |
| `active`        | `active` (`cancelAtPeriodEnd` if scheduled) | yes                              |
| `pending`       | `grace` (a renewal charge failed, retrying) | yes, 3 days                      |
| `halted`        | `grace`, then `on_hold` after the 3 days    | until grace ends                 |
| `paused`        | `paused`                                    | no                               |
| `cancelled`     | `cancelled`                                 | until the end of the paid period |
| `completed`     | `expired`                                   | no                               |

An `active` subscription more than 3 days past its period end with no renewal seen is treated
as expired, so missed webhooks never grant Premium forever.

### Webhooks

Configure in Razorpay Dashboard → Account & Settings → Webhooks:

- URL: `https://<api host>/v1/webhooks/razorpay`
- Secret: the value of `RAZORPAY_WEBHOOK_SECRET`
- Events: `subscription.authenticated`, `subscription.activated`, `subscription.charged`,
  `subscription.pending`, `subscription.halted`, `subscription.cancelled`,
  `subscription.completed`, `subscription.paused`, `subscription.resumed`, `payment.failed`,
  `refund.processed`

Each delivery is checked with `HMAC_SHA256(raw body, webhook secret)` before parsing, then
recorded in `billing_events` under its `X-Razorpay-Event-Id`. A repeat of a processed event
answers `200 {status: "duplicate"}`; one that failed half-way (or got stuck for 5 minutes) is
processed again. Failures answer `500`, so Razorpay retries. Events about subscriptions NutriX did
not create answer `200 {status: "ignored"}`. `payment.failed` carries no subscription: it is
found through the payment's invoice.

Razorpay needs a public HTTPS URL. On a laptop, use a tunnel (for example
`cloudflared tunnel --url http://localhost:4000`) and set that URL in the **test-mode** dashboard.
Without webhooks, test mode still works: the entitlement poll and the reconcile job pick up the
payment.

### Reconciliation

The worker runs `billing.reconcile` every 6 hours: every pending, active, grace, on-hold or paused
subscription (and cancelled ones still inside their paid period, once a day) is fetched again,
renewals are recorded, and checkouts left unpaid for 48 hours are marked `expired`.

### Plans

Razorpay plans are created once per mode (test/live) with:

```bash
npm run billing:razorpay:plans
```

It finds existing plans by `notes.nutrix_plan_id` and amount, creates only what is missing
(plans are immutable on Razorpay: a price change means a new plan), and stores the ids in
`system_config` under `billing.razorpay.plans.test` or `.live`. It prints plan ids and the mode,
never keys. Until it has run, starting a checkout answers `503` naming the command.

## Google Play

Product `nutrix_premium` with base plans `monthly` and `yearly` (create them in Play Console with
the same ids and prices).

1. The app launches billing with `obfuscatedAccountId = playAccountId`.
2. After purchase it posts `{productId, purchaseToken}` to `/v1/billing/play/purchases`.
3. The backend calls `purchases.subscriptionsv2.get`, refuses a token bought for another account
   or already linked to one (`PURCHASE_IN_USE`), acknowledges the purchase (Play refunds
   unacknowledged purchases after 3 days), marks the purchase it replaced (`linkedPurchaseToken`,
   upgrades and resubscribes) as `replaced`, and records the order as a payment.
4. Play's own grace period and account hold are used as Play reports them.

RTDN: create a Pub/Sub topic, grant `google-play-developer-notifications@system.gserviceaccount.com`
publish rights, add the topic in Play Console → Monetisation setup, and create a **push**
subscription to `https://<api host>/v1/webhooks/play-rtdn` with authentication enabled. Set
`PLAY_RTDN_AUDIENCE` to the audience you configure there and `PLAY_RTDN_SERVICE_ACCOUNT_EMAIL` to
the push service account. The backend verifies the OIDC token (issuer, audience, email), skips
duplicate message ids, and handles every notification type, including voided purchases (refunds),
by re-fetching the purchase. Messages for unknown tokens are acknowledged and ignored.

Credentials: a service account with **View financial data** and **Manage orders and
subscriptions** in Play Console, its JSON key file at the path in
`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`. Play Console costs a one-time US$25; until it exists both Play
endpoints answer `503` and `plans[].providers.play.available` is `false`.

Play orders are recorded at the list price: Google does not report the price paid (taxes and
local pricing are Google's). Receipts for Play purchases come from Google
(`receiptAvailable: false`).

## Entitlement rules

- Candidates: every subscription and every grant inside its window.
- Ranking: active (and grants) > cancelled-but-paid > grace; ties go to the latest end date.
- Grace: Razorpay `pending`/`halted` keep Premium for 3 days from the failed renewal; Play uses its
  own grace period.
- Cached for 60 s in Redis (`entitlement:<userId>`), invalidated on every change; a cached Premium
  answer past its end date is ignored.
- Used by AI quotas (premium table), ads (off for Premium) and the weekly AI analysis flag.

## Receipts and GST

`GET /v1/billing/payments/{id}/receipt.pdf` is a **payment receipt, not a GST tax invoice**: the
PDF says so. NutriX is not GST-registered yet. Once there is a GSTIN, invoices need the GSTIN,
HSN/SAC code (998439 or as advised), tax breakdown and place of supply; add them to the receipt
renderer then. Receipt numbers run `NX-<year>-000001` upwards.

## Refunds

`billing.refund(paymentId, {amountPaise?, reason, actor})` refunds through Razorpay's refunds API
(full by default, partial allowed) and updates the payment; `refund.processed` webhooks keep it in
step. Refunding a refunded payment answers `409`. Exposed in the admin dashboard in Phase 10.

## Ads

`GET /v1/ads/config`:

```json
{
  "enabled": true,
  "reason": null,
  "provider": "admob",
  "testMode": true,
  "nonPersonalizedOnly": true,
  "placements": {
    "today_banner": {
      "enabled": true,
      "format": "banner",
      "unitId": "ca-app-pub-3940256099942544/9214589741"
    }
  },
  "blockedScreens": [
    "workout_session",
    "onboarding",
    "health",
    "coach",
    "privacy",
    "premium",
    "auth"
  ],
  "frequency": { "maxPerScreen": 1, "minRefreshSeconds": 60, "interstitials": false },
  "rewarded": { "enabled": false, "unitId": null }
}
```

- Off for Premium (`reason: "premium"`), when `ADS_ENABLED=false` (`disabled`), and in production
  while the unit ids are still Google's test units (`not_configured`).
- Placements: Today banner, Progress native, Diet banner, workout-history banner. Never during a
  workout, onboarding, health questions, the coach or privacy screens; no interstitials.
- Ads are **non-personalised only**: there is no consent purpose for ad personalisation, and
  health-app users should not be profiled for ads.
- Rewarded ads: server-side verification is implemented (ECDSA signature against Google's
  published keys, cached; one credit per `transaction_id`) but `ADS_REWARDED_ENABLED=false`, so
  verified callbacks are answered `ignored` and nothing is credited.

## Account deletion

- Requesting deletion stops web renewals (Razorpay cancel at the end of the cycle); access
  continues until then. Play subscriptions must be cancelled by the user in Google Play: the app
  links there.
- On erasure, anything that could still charge is cancelled outright, grants, billing customer
  links and ad credits are deleted, and subscriptions and payments are **kept for accounting but
  unlinked**: `userId` becomes `null`, the purchase token is removed, and only a peppered hash of
  the old user id remains. The data export includes subscriptions (no tokens), payments, grants
  and ad credits.

## Configuration

| Variable                                                 | Default           | Notes                                                          |
| -------------------------------------------------------- | ----------------- | -------------------------------------------------------------- |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`                | empty             | Both or neither. `rzp_live_` only with `NODE_ENV=production`   |
| `RAZORPAY_WEBHOOK_SECRET`                                | empty             | Generate with `openssl rand -hex 32`; webhook `503` without it |
| `GOOGLE_PLAY_PACKAGE_NAME`                               | `in.nutrix.app`   |                                                                |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`                       | empty             | Path to the key file                                           |
| `PLAY_RTDN_AUDIENCE` / `PLAY_RTDN_SERVICE_ACCOUNT_EMAIL` | empty             | Pub/Sub push authentication                                    |
| `ADS_ENABLED`                                            | `true`            |                                                                |
| `ADMOB_ANDROID_{BANNER,NATIVE,REWARDED}_UNIT_ID`         | Google test units | Real units required in production                              |
| `ADS_REWARDED_ENABLED`                                   | `false`           |                                                                |

Keys never appear in logs, docs or tests: tests use fake keys and an in-memory Razorpay.
