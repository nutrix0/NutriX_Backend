# API conventions

The machine-readable contract is [`openapi.json`](openapi.json), generated from the Zod schemas (`npm run openapi`). It's also served at `GET /v1/openapi.json` outside production. Clients should generate their types from it.

## Basics

- Base path `/v1`. Breaking changes require a new major version path. Additive changes don't.
- JSON request and response bodies (UTF-8). Request bodies are limited to `BODY_LIMIT` (100 kB by default).
- Every response carries `X-Request-Id`. Send your own (8–128 chars of `A–Z a–z 0–9 . _ : -`) to correlate client and server logs. Otherwise one is generated.
- Localized text is selected with `Accept-Language` (`en` default, `hi` supported).

## Errors

All errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details with content type `application/problem+json`:

```json
{
  "type": "urn:nutrix:problem:validation-failed",
  "title": "Request validation failed",
  "status": 400,
  "code": "VALIDATION_FAILED",
  "detail": "One or more fields are invalid.",
  "instance": "/v1/profile",
  "requestId": "01MAFB2ZDZ7QWXREBGTMR9Q0AQ",
  "errors": [
    {
      "path": "body.weightKg",
      "message": "Too small: expected number to be >=20",
      "code": "too_small"
    }
  ]
}
```

Switch on `code`, never on `title` or `detail`.

| Code                            | Status | When                                                                                                                                                  |
| ------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED`             | 400    | Body, query or params failed validation (`errors[]` lists each field as `location.path`)                                                              |
| `MALFORMED_JSON`                | 400    | Body isn't valid JSON                                                                                                                                 |
| `UNAUTHORIZED`                  | 401    | No access token sent (`WWW-Authenticate: Bearer`)                                                                                                     |
| `TOKEN_EXPIRED`                 | 401    | Access token expired: refresh, then retry once                                                                                                        |
| `INVALID_TOKEN`                 | 401    | Access token invalid or its session was revoked: sign in again                                                                                        |
| `INVALID_REFRESH_TOKEN`         | 401    | Refresh token unknown, expired, revoked or reused: sign in again                                                                                      |
| `INVALID_CREDENTIALS`           | 401    | Wrong email or password (also 400 for a wrong current password on change)                                                                             |
| `INVALID_CODE`                  | 400    | Emailed code wrong, expired, used, or out of attempts                                                                                                 |
| `FORBIDDEN`                     | 403    | Authenticated but not allowed (missing permission, suspended account)                                                                                 |
| `AGE_RESTRICTED`                | 403    | Under 18                                                                                                                                              |
| `CONSENT_REQUIRED`              | 403    | The feature needs a consent the user hasn't granted (`detail` names it)                                                                               |
| `FEATURE_DISABLED`              | 404    | Feature not configured on this server (e.g. Google Sign-In)                                                                                           |
| `EMAIL_ALREADY_REGISTERED`      | 409    | An account with this email exists                                                                                                                     |
| `NOTICE_VERSION_MISMATCH`       | 409    | The terms/privacy notice version sent isn't current: re-show the document                                                                             |
| `CONSENT_NOT_WITHDRAWABLE`      | 409    | `terms` / `privacy_notice` can only end by deleting the account                                                                                       |
| `ONBOARDING_INCOMPLETE`         | 409    | Required onboarding steps missing (`errors` lists them)                                                                                               |
| `MEAL_PLAN_INVALID`             | 422    | A meal plan edit breaks a safety rule or isn't an offered alternative (`errors[].code`)                                                               |
| `NUTRITION_LIBRARY_UNAVAILABLE` | 503    | The food library isn't imported on this server yet; retry later                                                                                       |
| `AI_QUOTA_EXCEEDED`             | 429    | The AI allowance for this window is used up; `Retry-After` and `AI-Quota-Reset` (ISO time) say when it resets. The standard plan endpoints still work |
| `AI_UNAVAILABLE`                | 503    | The coach can't answer: no AI key on the server, or the daily budget is spent (`Retry-After`). Nothing was stored; safety messages are still answered |
| `PROPOSAL_EXPIRED`              | 409    | A coach suggestion is older than 7 days                                                                                                               |
| `PROPOSAL_STALE`                | 409    | A coach suggestion no longer fits the current plan or profile; nothing was changed                                                                    |
| `TOO_MANY_ATTEMPTS`             | 429    | Account locked after failed logins, or code requested too soon; honour `Retry-After`                                                                  |
| `NOT_FOUND`                     | 404    | Resource doesn't exist (or isn't yours)                                                                                                               |
| `ROUTE_NOT_FOUND`               | 404    | No such endpoint                                                                                                                                      |
| `CONFLICT`                      | 409    | State conflict (e.g. duplicate)                                                                                                                       |
| `PAYLOAD_TOO_LARGE`             | 413    | Body over the limit                                                                                                                                   |
| `UNSUPPORTED_MEDIA_TYPE`        | 415    | Unsupported body encoding/charset                                                                                                                     |
| `RATE_LIMITED`                  | 429    | Too many requests; honour `Retry-After` (seconds)                                                                                                     |
| `INTERNAL`                      | 500    | Unexpected server error (quote `requestId` to support)                                                                                                |
| `SERVICE_UNAVAILABLE`           | 503    | A dependency is temporarily down; retry with backoff                                                                                                  |

## Idempotency and concurrency

- `Idempotency-Key` (8–100 letters, digits, `-`, `_`) is **required** on `POST /v1/workout-sessions/sync`, `POST /v1/nutrition/sync`, `POST /v1/meal-plans/generate`, `POST /v1/workout-plans/generate` and `POST /v1/coach/conversations/{id}/messages` (and will be on payments). Coach messages are idempotent by `clientMessageId`: a retry replays the stored reply (see [ai.md](ai.md#coach-chat)). The first successful response is replayed for 24 h (`Idempotent-Replayed: true`); the same key with a different body is `422 IDEMPOTENCY_KEY_REUSED`; while the first request runs, retries get `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After`.
- Plans return an `ETag`; `PATCH` needs `If-Match` (`428 PRECONDITION_REQUIRED` without it, `412 PRECONDITION_FAILED` if the plan changed).
- CMS drafts work the same way: `PATCH`, submit, reject and publish under `/v1/admin/content` need the draft's `If-Match` ([cms.md](cms.md)).

## Rate limits

A global per-IP limit (`RATE_LIMIT_GLOBAL_PER_MIN`, default 300/min). Responses include `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`. A `429` includes `Retry-After`. Auth routes have stricter limits of their own (see [auth.md](auth.md#abuse-protection)); AI generation is limited to 10 requests/min and coach messages to 20/min, on top of the per-user AI quotas in [ai.md](ai.md#quotas). `/healthz` and `/readyz` are not limited.

## Authentication

Send `Authorization: Bearer <accessToken>`. Tokens come from `/v1/auth/register`, `/login`, `/google` and `/refresh`. `GET /v1/me`, sign-in results (`user`) and `/refresh` carry `deletionScheduledFor` (ISO instant or `null`): while it is set, show a "your account will be deleted on …" banner with **Cancel deletion**. Responses carrying tokens or personal data are sent with `Cache-Control: no-store`. The full model is described in [auth.md](auth.md).

## Current endpoints

| Method                            | Path                                                                                                              | Auth             | Purpose                                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| GET                               | `/healthz`                                                                                                        | none             | Liveness: process is up                                                                                          |
| GET                               | `/readyz`                                                                                                         | none             | Readiness: `mongo` and `redis` required, `worker` heartbeat informational. 503 when not ready                    |
| GET                               | `/v1/config/app`                                                                                                  | none             | `android.minVersion` (force update below), `android.latestVersion`, `maintenance`, `features` flags. Cached 30 s |
| GET                               | `/v1/openapi.json` · `/docs`                                                                                      | none             | OpenAPI 3.1 and Swagger UI (off in production unless `OPENAPI_ENABLED=true`)                                     |
| POST                              | `/v1/auth/register`                                                                                               | none             | Email + password account (18+, current consent versions)                                                         |
| POST                              | `/v1/auth/login`                                                                                                  | none             | Sign in                                                                                                          |
| POST                              | `/v1/auth/google`                                                                                                 | none             | Sign in / sign up with a Google ID token                                                                         |
| POST                              | `/v1/auth/refresh`                                                                                                | none             | Rotate refresh token, new access token                                                                           |
| POST                              | `/v1/auth/logout`                                                                                                 | none             | End the session of the given refresh token                                                                       |
| POST                              | `/v1/auth/logout-all`                                                                                             | bearer           | End every session                                                                                                |
| POST                              | `/v1/auth/email/verify/request` · `/confirm`                                                                      | bearer           | Email verification code                                                                                          |
| POST                              | `/v1/auth/password/forgot` · `/reset`                                                                             | none             | Reset by emailed code (signs out everywhere)                                                                     |
| POST                              | `/v1/auth/password/change`                                                                                        | bearer           | Change password (signs out other devices)                                                                        |
| GET / DELETE                      | `/v1/auth/sessions` · `/v1/auth/sessions/{id}`                                                                    | bearer           | List devices / sign one out                                                                                      |
| GET / PATCH                       | `/v1/me`                                                                                                          | bearer           | Account, onboarding summary; language, time zone, units                                                          |
| GET                               | `/v1/legal/{doc}`                                                                                                 | none             | `privacy-notice`, `terms`, `health-disclaimer` (markdown + version)                                              |
| GET                               | `/v1/privacy/consents`                                                                                            | bearer           | State of every consent purpose                                                                                   |
| PUT                               | `/v1/privacy/consents/{purpose}`                                                                                  | bearer           | Grant or withdraw                                                                                                |
| GET                               | `/v1/onboarding`                                                                                                  | bearer           | Steps, progress, answers (localized)                                                                             |
| PATCH                             | `/v1/onboarding/steps/{step}`                                                                                     | bearer           | Save one step                                                                                                    |
| POST                              | `/v1/onboarding/complete`                                                                                         | bearer           | Finish onboarding                                                                                                |
| GET / PATCH                       | `/v1/profile`                                                                                                     | bearer           | Fitness profile sections                                                                                         |
| GET                               | `/v1/health-profile/questionnaire`                                                                                | none             | Health questions (localized)                                                                                     |
| GET / PUT                         | `/v1/health-profile`                                                                                              | bearer + consent | Encrypted health answers and safety assessment                                                                   |
| GET                               | `/v1/targets/current`                                                                                             | bearer           | Current targets (recomputed if stale) + safety summary                                                           |
| GET                               | `/v1/targets/history`                                                                                             | bearer           | Past targets, newest first (`limit`, `cursor`)                                                                   |
| POST                              | `/v1/targets/preview`                                                                                             | bearer           | What-if targets for changed inputs; nothing saved (60/min)                                                       |
| GET                               | `/v1/public/exercises` · `/{slug}`                                                                                | none             | Exercise library for SEO pages (cacheable)                                                                       |
| GET                               | `/v1/exercises` · `/{idOrSlug}` · `/history`                                                                      | bearer           | Library with `safeForUser`, exercise history with e1RM                                                           |
| GET                               | `/v1/workout-plans/active` · `/` · `/{id}`                                                                        | bearer           | Plans with live validation (ETag)                                                                                |
| POST                              | `/v1/workout-plans/from-template` · `/`                                                                           | bearer           | Build from profile / create custom                                                                               |
| PATCH                             | `/v1/workout-plans/{id}`                                                                                          | bearer           | Edit (`If-Match` required)                                                                                       |
| POST                              | `/v1/workout-plans/{id}/activate`                                                                                 | bearer           | Make active                                                                                                      |
| GET / POST                        | `/v1/workout-plans/{id}/items/{itemId}/…`                                                                         | bearer           | `alternatives` / `swap`                                                                                          |
| GET                               | `/v1/workouts/today` · `calendar` · `volume`                                                                      | bearer           | Today's workout, calendar, weekly sets per muscle                                                                |
| GET                               | `/v1/workouts/overload-suggestions`                                                                               | bearer           | Next-session targets                                                                                             |
| POST                              | `/v1/workout-sessions/sync`                                                                                       | bearer + key     | Offline upload; `Idempotency-Key` required                                                                       |
| GET / DELETE                      | `/v1/workout-sessions` · `/{id}`                                                                                  | bearer           | Logged sessions                                                                                                  |
| GET                               | `/v1/personal-records`                                                                                            | bearer           | Current records                                                                                                  |
| GET                               | `/v1/public/foods` · `/{slug}` · `/v1/public/recipes/{slug}`                                                      | none             | Food and recipe library for SEO pages (cacheable)                                                                |
| GET                               | `/v1/foods` · `/{idOrSlug}`                                                                                       | bearer           | Library with `safeForUser` and reasons                                                                           |
| GET                               | `/v1/meal-plans/current` · `/` · `/{id}` · `/{id}/days/{date}`                                                    | bearer           | This week's plan (built on first use), history, one day (ETag)                                                   |
| POST                              | `/v1/meal-plans/regenerate`                                                                                       | bearer           | Fresh plan for this week                                                                                         |
| GET                               | `/v1/meal-plans/{id}/shopping-list`                                                                               | bearer           | Ingredients for the plan or a date range                                                                         |
| GET / POST / PATCH                | `/v1/meal-plans/{id}/days/{date}/meals/{slot}/items/{index}` · `/alternatives` · `/swap`                          | bearer           | Alternatives, swap, portion (`If-Match` required to change)                                                      |
| GET                               | `/v1/ai/status`                                                                                                   | bearer           | Whether AI is on (`reason`: `not_configured`, `budget_exhausted`), tier, quotas used                             |
| POST                              | `/v1/meal-plans/generate` · `/v1/workout-plans/generate`                                                          | bearer + key     | AI plan job (`202`, `Location`); needs `ai_processing` consent; standard plan if AI is off                       |
| GET                               | `/v1/ai/jobs/{id}`                                                                                                | bearer           | Job status, stage, progress and result (`planId`, `mode`, `fallbackReason`)                                      |
| GET / POST                        | `/v1/coach/conversations`                                                                                         | bearer           | List (cursor) or start a conversation                                                                            |
| GET / DELETE                      | `/v1/coach/conversations/{id}/messages` · `/v1/coach/conversations/{id}`                                          | bearer           | Messages newest first (cursor); delete a conversation with its messages and suggestions                          |
| POST                              | `/v1/coach/conversations/{id}/messages`                                                                           | bearer + key     | Send a message; reply as SSE (`delta`, `tool`, `proposal`, `done`, `error`) or JSON                              |
| GET / POST                        | `/v1/coach/proposals` · `/{id}/accept` · `/{id}/reject`                                                           | bearer           | Coach suggestions; accept re-validates and applies, reject; expire after 7 days                                  |
| GET / DELETE                      | `/v1/coach/memories` · `/{id}`                                                                                    | bearer           | What the coach remembers (only with `ai_memory`); forget one or all                                              |
| POST                              | `/v1/nutrition/sync`                                                                                              | bearer + key     | Offline food and water upload; `Idempotency-Key` required                                                        |
| POST                              | `/v1/nutrition/log-planned-meal`                                                                                  | bearer           | Log a planned meal (idempotent by `clientId`)                                                                    |
| GET                               | `/v1/nutrition/day` · `recent` · `history`                                                                        | bearer           | Day summary, most-logged items, daily totals                                                                     |
| DELETE                            | `/v1/nutrition/entries/{id}` · `/water/{id}`                                                                      | bearer           | Delete a logged entry                                                                                            |
| POST                              | `/v1/progress/sync`                                                                                               | bearer + key     | Offline body metrics, sleep and steps; `Idempotency-Key` required                                                |
| GET / DELETE                      | `/v1/progress/body-metrics` · `/sleep` · `/steps` · `/{id}`                                                       | bearer           | Logs by range (`from`, `to`; default 90 days); delete keeps a tombstone                                          |
| GET                               | `/v1/progress/streaks` · `/badges`                                                                                | bearer           | Workout, logging and water streaks; badges with progress                                                         |
| GET                               | `/v1/progress/summary`                                                                                            | bearer           | Week or month summary (`range`, `date`) with en/hi insights                                                      |
| GET                               | `/v1/progress/export.csv` · `/report.pdf`                                                                         | bearer           | Daily CSV (`from`, `to`) and PDF report; 10 an hour                                                              |
| GET                               | `/v1/progress/weekly-reports` · `/{weekStart}`                                                                    | bearer           | Weekly reports (made Monday 06:00 local)                                                                         |
| POST / DELETE                     | `/v1/notifications/push-tokens`                                                                                   | bearer           | Register / unregister an Expo push token                                                                         |
| GET / PATCH                       | `/v1/notifications/preferences`                                                                                   | bearer           | Categories (opt-in, push, reminder time) and quiet hours                                                         |
| GET / POST                        | `/v1/notifications` · `/unread-count` · `/{id}/read` · `/read-all`                                                | bearer           | Inbox (cursor), unread count, mark read                                                                          |
| GET                               | `/v1/dashboard/today`                                                                                             | bearer           | Home screen in one call                                                                                          |
| GET                               | `/v1/privacy/export`                                                                                              | bearer           | All your data as one JSON attachment (5 a day); see [privacy.md](privacy.md#data-export)                         |
| GET / POST / DELETE               | `/v1/privacy/deletion`                                                                                            | bearer           | Deletion status / schedule in 30 days (password or code; signs out everywhere) / cancel                          |
| POST                              | `/v1/privacy/deletion/code`                                                                                       | bearer           | Email a confirmation code (Google-only accounts)                                                                 |
| POST                              | `/v1/public/deletion-requests` · `/confirm`                                                                       | none             | Deletion without the app: always 202; emailed single-use link → confirm                                          |
| GET                               | `/v1/public/recipes`                                                                                              | none             | Recipe list/search with pagination (cacheable)                                                                   |
| GET                               | `/v1/public/sitemap`                                                                                              | none             | Slug, names and `updatedAt` of every published exercise, food and recipe                                         |
| GET                               | `/v1/billing/plans`                                                                                               | none             | Premium plans, prices, provider availability, benefits (cached 5 min)                                            |
| GET                               | `/v1/billing/entitlement`                                                                                         | bearer           | Premium tier, source, status, period, grace, features, `playAccountId`, `pendingCheckout`                        |
| POST                              | `/v1/billing/razorpay/subscriptions`                                                                              | bearer + key     | Start a web checkout → Razorpay Checkout options; `409 ALREADY_SUBSCRIBED` if Premium                            |
| POST                              | `/v1/billing/razorpay/verify` · `/cancel`                                                                         | bearer           | Confirm a paid checkout (signature + fetch) / stop renewal at period end                                         |
| POST                              | `/v1/billing/play/purchases`                                                                                      | bearer           | Register a Play purchase token; `409 PURCHASE_IN_USE`; `503` until Play is configured                            |
| GET                               | `/v1/billing/payments` · `/{id}/receipt.pdf`                                                                      | bearer           | Payment history; receipt PDF (not a GST invoice)                                                                 |
| GET                               | `/v1/ads/config`                                                                                                  | optional         | Whether to show ads, placements, AdMob unit ids, frequency caps                                                  |
| POST                              | `/v1/webhooks/razorpay` · `/v1/webhooks/play-rtdn`                                                                | signature        | Provider webhooks; see [billing.md](billing.md)                                                                  |
| GET                               | `/v1/webhooks/admob-ssv`                                                                                          | signature        | Rewarded-ad verification (ignored while rewarded ads are off)                                                    |
| GET · POST · PATCH · DELETE       | `/v1/admin/content/…`                                                                                             | bearer (staff)   | Content CMS: drafts, review, publish, retire; see [cms.md](cms.md#endpoints)                                     |
| POST                              | `/v1/admin/auth/login` · `/v1/auth/mfa/password` · `/enrol` · `/verify`                                           | none → mfaToken  | Staff sign-in with TOTP; see [admin.md](admin.md#staff-sign-in)                                                  |
| POST                              | `/v1/admin/auth/invite/accept`                                                                                    | invite token     | Set a password from a staff invitation                                                                           |
| GET · POST · PUT · PATCH · DELETE | `/v1/admin/…` (users, subscriptions, payments, ai, config, campaigns, support, feedback, analytics, audit, staff) | admin session    | Staff dashboard API; permissions, step-up and audit per route in [admin.md](admin.md)                            |
| GET / POST                        | `/v1/support/tickets` · `/{id}` · `/{id}/messages`                                                                | bearer           | Support requests (20 an hour, 10 open at most)                                                                   |
| POST                              | `/v1/feedback`                                                                                                    | bearer           | App rating 1–5 with optional comment (10 an hour)                                                                |

Meal and workout plans include `generation`: `null` for plans built directly, otherwise the job's provenance (`mode` `ai` or `template`, `model`, `promptVersion`, `attempts`, `fallbackReason`, `jobId`). Show "standard plan" when `mode` is `template`.

`/v1/config/app` values live in the `system_config` collection (keys `app.android.minVersion`, `app.android.latestVersion`, `app.maintenance`, and `features.flags`, returned as `features`). Staff edit them with `PUT /v1/admin/config/{key}` (validated, versioned, with rollback; see [admin.md](admin.md#settings-and-feature-flags)). Invalid values are ignored in favour of safe defaults.

The planned endpoint list for later phases is in the NutriX plan (`docs/plan/04-api-design.md`).
