# NutriX Backend

API and background worker for **NutriX**, an AI-powered fitness and nutrition platform for India.
Node.js 22 · Express 5 · TypeScript · MongoDB (Mongoose 9) · Redis (BullMQ, rate limits) · Zod.

> **Status: Phase 9 (Premium, payments and ads) built.** Razorpay web subscriptions work end to end
> in test mode; Google Play Billing is code-complete and answers `503` until a Play Console service
> account is configured. AI (Phase 6) stays disabled until an `ANTHROPIC_API_KEY` is configured:
> without a key the plan endpoints return the standard plan and the coach returns
> `503 AI_UNAVAILABLE` for non-safety messages. Phases 1–8 are below.
> The product plan, database design, full endpoint list and roadmap live in the main repo under
> `docs/plan/` (NutriX). This README covers working on the backend.

## What's in Phase 10 (admin core)

| Area          | What exists                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff sign-in | Password + TOTP (RFC 6238, recovery codes, replay protection) for every staff role; admin sessions 30 min idle / 8 h; step-up for sensitive actions |
| Users         | Exact email/id search, filters, masked PII with audited reveal, suspend, force sign-out, Premium grants, role changes, deletion on behalf           |
| Billing       | Subscriptions and payments across Razorpay and Play, partial/full Razorpay refunds, manual reconcile                                                |
| Settings      | Typed, versioned settings with rollback: feature flags (in `/v1/config/app`), ads, plan highlight, AI kill switch, quotas, budget, prices, routing  |
| Messaging     | Segmented campaigns (inbox; push only with opt-in and marketing consent), support tickets and in-app feedback                                       |
| Insight       | Nightly analytics roll-up (DAU/WAU/MAU, funnel, conversions, MRR, churn, AI spend), AI usage with pseudonymous top users, hash-chained audit log    |

How it works: [docs/admin.md](docs/admin.md), [ADR 0012](docs/adr/0012-staff-mfa-admin-sessions-and-hash-chained-audit.md). First super admin: `npm run admin:create -- --email you@example.com --role super_admin --dob 1990-01-31`.

## What's in Phase 10 (content CMS)

| Area     | What exists                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content  | `/v1/admin/content/*` for exercises, foods, recipes and badges: drafts, review queue, diff, history; legal document versions read-only                                                      |
| Workflow | Draft → submit → publish by a different person (`content:publish`, admins only), reject with comments, retire/restore, `ETag`/`If-Match`, audit log                                         |
| Checks   | The importers' validation and engine checks; recipe nutrition and diet/allergen flags computed; review note required for safety-relevant changes                                            |
| Publish  | Live at once (library caches invalidated, content versions bumped), optional signed website revalidation webhook                                                                            |
| Files    | Imports skip CMS-owned items (reported as conflicts); `npm run content:export` writes CMS changes back to `content/*.json` ([ADR 0013](docs/adr/0013-cms-revisions-and-import-handback.md)) |

How it works: [docs/cms.md](docs/cms.md).

## What's in Phase 9

| Area         | What exists                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plans        | `GET /v1/billing/plans`: ₹29/month and ₹249/year, per-provider availability, en/hi benefits (AI benefits marked unavailable while AI is off)        |
| Entitlement  | One Premium answer from Razorpay, Play and admin grants (`GET /v1/billing/entitlement`, `entitlement` on `/me`), Redis-cached, drives AI quotas/ads |
| Web checkout | Razorpay Subscriptions: idempotent create, signed verify + fetch, cancel at period end, webhooks (HMAC, de-duplicated), reconcile every 6 h         |
| Google Play  | `subscriptionsv2` verification, acknowledge, one account per purchase token, upgrades, RTDN with Pub/Sub OIDC; `503` until configured               |
| Payments     | History and en/hi receipt PDFs (receipts, not GST invoices), refunds and grants as service methods for the Phase 10 admin                           |
| Ads          | `GET /v1/ads/config`: AdMob test units, non-personalised only, off for Premium and on sensitive screens; rewarded-ad SSV built but switched off     |
| Deletion     | Web renewals stop when deletion is requested; on erasure payments are kept for accounting with the user unlinked                                    |

Setup (Razorpay plans, webhooks, Play Console, RTDN) and the state machine: [docs/billing.md](docs/billing.md).

## What's in Phase 8

| Area             | What exists                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data export      | `GET /v1/privacy/export`: everything about the user as one streamed JSON file (health answers decrypted with consent, push tokens masked, no hashes), 5 a day, audited |
| Account deletion | Re-authenticated request (password, or emailed code for Google-only accounts), 30-day grace with cancel, all sessions revoked, en/hi emails, banner field on `/me`     |
| Public deletion  | `POST /v1/public/deletion-requests` (Google Play's deletion URL): always 202, single-use 24 h link, hashed at rest, rate-limited by IP and per account                 |
| Erasure job      | Daily BullMQ job: every module's data deleted, encryption key crypto-shredded, user removed; idempotent and resumable; only a hashed proof-of-erasure record stays     |
| Coverage tests   | Every collection with a `userId` must be erased and exported (or excluded with a reason), checked against the registered Mongoose models                               |
| Website content  | `GET /v1/public/sitemap` (every published slug + `updatedAt`) and `GET /v1/public/recipes` (paginated) for the Next.js SEO pages                                       |

How it works and what the website and app should call: [docs/privacy.md](docs/privacy.md).

## What's in Phase 7

| Area          | What exists                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Logs          | Body metrics (weight, girths, body fat), sleep and steps with offline sync (`POST /v1/progress/sync`); a new latest weigh-in updates the profile weight and recomputes targets |
| Trends        | Pure `src/engine/progress/`: EMA with a band, weekly rate with 95 % interval and pace vs plan (no statement below 3 weigh-ins over 7 days), e1RM progression, sets per muscle  |
| Streaks       | Workout (scheduled days, make-up day, 1 freeze/week), logging and water streaks, computed from the logs in the user's time zone                                                |
| Badges        | 23 en/hi badges (`content/achievements.json`, `npm run content:achievements`), awarded idempotently after every sync, with inbox notifications                                 |
| Reports       | Week/month summary with deterministic en/hi insights, weekly report job (Monday 06:00 local), CSV export and A4 PDF (Hindi shaped with bundled Noto fonts)                     |
| Notifications | Inbox, per-category opt-in, quiet hours (22:00–07:00 default), workout/meal/water reminders every 15 min with de-dup, push via the free Expo Push API                          |
| Dashboard     | `GET /v1/dashboard/today`: workout, nutrition, water, steps, sleep, streaks, unread count, coach proposals (AI on only), latest weekly report                                  |

How it works and what the app should call: [docs/progress.md](docs/progress.md).

## What's in Phase 6

| Area           | What exists                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Provider layer | `AiProvider` with a Claude adapter (structured output, prompt caching, refusals, server-side fallback, streaming) and a disabled provider when no key is set                         |
| Plan jobs      | `POST /v1/meal-plans/generate` and `/v1/workout-plans/generate` → BullMQ job; model picks from a safe catalogue, engine builds, validator gates; repair → escalation → standard plan |
| Cost controls  | Per-tier quotas on Redis (429 `AI_QUOTA_EXCEEDED`), daily budget breaker, `ai_usage` ledger of every call, `GET /v1/ai/status`                                                       |
| Coach chat     | `/v1/coach/*`: conversations, streamed replies (SSE or JSON), 7 read-only tools, `propose_plan_change` cards the user accepts or rejects, consented memories                         |
| Safety         | Deterministic chat pre-screen (self-harm, severe symptoms, pregnancy warning signs, eating disorders, drug misuse; en/hi/Hinglish) with fixed helpline responses                     |
| Quality        | Tests use a scripted provider and a fake `fetch`: no key, no network, no cost. Live evals are opt-in (`RUN_LIVE_EVALS=1 npm run evals`)                                              |

How it works and how to turn it on: [docs/ai.md](docs/ai.md).

## What's in Phase 5

| Area         | What exists                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Food library | 252 foods (USDA FoodData Central, CC0; en/hi names, Hinglish aliases, Indian servings) and 187 Indian recipes with nutrition computed from ingredients; public SEO endpoints |
| Meal planner | Deterministic weekly plans for every diet, Jain, allergy, restriction, budget and 3–6 meals; training days get more energy; first plan built on onboarding                   |
| Validation   | Safety errors block saving, fit problems are warnings; plans re-validated on every read; screening hides calorie numbers or the water target where needed                    |
| Plans API    | Current week, regenerate, history, day view, safe swaps and portion edits with `If-Match`/ETag, shopping list                                                                |
| Logging      | Offline food and water sync (server-computed nutrients, quick add with Atwater check), "ate as planned", day summary ± uncertainty, recent items, history                    |
| Quality      | 296 tests; all 9,504 profile combinations plan safely and validly on the real content, within ±15 % of the calorie target                                                    |

How it works: [docs/nutrition.md](docs/nutrition.md).

## What's in Phase 4

| Area             | What exists                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exercise library | 168 exercises (`content/exercises.json`, en/hi names, Hinglish aliases, contraindication tags), validated import (`npm run content:exercises`), public SEO endpoints |
| Plan builder     | Deterministic plans for any goal, level, home/gym, equipment, 1–7 days and 15–90 min, respecting screening and weekly volume targets; starter plan on onboarding     |
| Validation       | One validator for template, custom and (later) AI plans; safety errors block saving, fit problems are warnings; plans re-validated on every read                     |
| Plans API        | Active plan, history, custom plans, edits with `If-Match`/ETag, activation, safe exercise swaps                                                                      |
| Logging          | Offline session sync (Idempotency-Key + ULID client ids, last edit wins), history, delete, exercise history with e1RM                                                |
| Progress         | Personal records (weight, e1RM, volume, reps, time), deterministic overload suggestions, today's workout in the user's time zone, calendar, weekly volume per muscle |
| Quality          | 236 tests; every goal × experience × location × days × minutes combination (3,528) yields a plan with no validation errors; 1,500 random screenings stay safe        |

How it works: [docs/workouts.md](docs/workouts.md).

## What's in Phase 3

| Area             | What exists                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fitness engine   | Pure, deterministic `src/engine/`: Mifflin-St Jeor BMR, TDEE with an error band, calorie targets with every safety bound, protein/fat/carbs/fibre, water, training volume and intensity caps |
| Indicators       | BMI and waist risk with Asian/Indian cut-offs, healthy weight range, time-to-goal estimate                                                                                                   |
| Safety screening | 33-rule table (PAR-Q+ answers, conditions, medications, pregnancy, injuries) → risk level, constraint tags, doctor-clearance, referrals (incl. Tele-MANAS); the assessment is encrypted      |
| Targets API      | `GET /v1/targets/current`, `/history` (paged) and `POST /v1/targets/preview` (what-if); recomputed automatically on profile, goal and health changes; localized notes (en/hi)                |
| Profile rules    | Weight loss blocked when underweight; target weight below BMI 18.5 refused; optional waist measurement                                                                                       |
| Trend maths      | Time-aware EMA and weight-loss rate with a 95% confidence interval, ready for progress tracking (Phase 7)                                                                                    |
| Review           | [docs/safety-rules.md](docs/safety-rules.md) is generated from the code for physician and dietitian sign-off; a test fails if it's stale                                                     |
| Quality          | 197 tests (95% line coverage, 100% on the engine), including property-based tests that no input produces a target below the floor or an unsafe rate                                          |

How it works and how clients should use it: [docs/fitness-engine.md](docs/fitness-engine.md).

## What's in Phase 2

| Area           | What exists                                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts       | Email + password sign-up (argon2id, 18+ age gate), Google Sign-In (ID token verified locally), email verification and password reset by 6-digit emailed code                           |
| Sessions       | 15-minute EdDSA access tokens, rotating refresh tokens (30-day sliding, 90-day absolute) with reuse detection, instant revocation, device list, sign out one/all                       |
| Abuse controls | Per-route Redis rate limits, per-account lockout after 5 failed logins, code attempt limits and resend cooldown, no account enumeration on login or reset                              |
| Privacy (DPDP) | Append-only consent ledger for 9 purposes, draft privacy notice / terms / health disclaimer served with versions, withdrawal hooks (withdrawing health consent deletes health data)    |
| Onboarding     | 7 progressive steps (basics, body, goal, activity, workout, diet, lifestyle) with Indian cuisines, diets, allergens and states; localized en/hi copy explaining why each step is asked |
| Health data    | Readiness questionnaire (PAR-Q+ style), conditions, medications, injuries, pregnancy; encrypted per user (AES-256-GCM envelope encryption) and rejected by the DB if not encrypted     |
| Roles          | `user`, `support`, `content_manager`, `analyst`, `admin`, `super_admin` mapped to permissions (`requirePermission`)                                                                    |
| Email          | `email` BullMQ queue sent by the worker over SMTP; Mailpit catches everything locally                                                                                                  |
| Docs           | Swagger UI at `/docs` (try requests with **Authorize**), OpenAPI 3.1 at `/v1/openapi.json`                                                                                             |
| Quality        | 143 tests (91% line coverage): full flows over HTTP on a real MongoDB replica set, real Redis and SMTP (Mailpit), plus unit tests for crypto, tokens and rules                         |

How each piece works and how the app should call it: [docs/auth.md](docs/auth.md).

## What's in Phase 1

| Area          | What exists                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| HTTP          | Express 5 app factory, security headers (helmet), CORS allowlist, JSON body limit, request IDs, structured access logs           |
| Errors        | RFC 9457 `application/problem+json` everywhere, with stable `code`s ([docs/api.md](docs/api.md))                                 |
| Validation    | Zod: environment at boot (fails fast), request parts via `validateRequest()`                                                     |
| Rate limiting | Global per-IP limit backed by Redis (shared across replicas); probes are exempt                                                  |
| Data          | Mongoose connection management, `migrate-mongo` migrations, baseline `system_config` collection                                  |
| Jobs          | BullMQ worker process with a heartbeat job; `/readyz` reports worker liveness                                                    |
| Endpoints     | `GET /healthz`, `GET /readyz`, `GET /v1/config/app` (force-update + maintenance banner, en/hi), `GET /v1/openapi.json`           |
| Ops           | Graceful shutdown, multi-stage Docker image (non-root, tini, healthcheck), Docker Compose dev stack                              |
| Quality       | 60 tests (unit + HTTP + real MongoDB + real Redis), ESLint strict type-checked, Prettier, GitHub Actions CI with secret scanning |

## Quick start

Requirements: Node.js ≥ 22.12, npm, and Docker (for Redis or the full local stack).

```bash
npm ci
cp .env.example .env                # then fill in MONGODB_URI (Atlas or local)
npm run keys:generate               # adds dev JWT signing and encryption keys to .env
docker compose up -d redis mailpit  # Redis on :6379, Mailpit SMTP on :1025, inbox on :8025
npm run migrate:up                  # apply database migrations
npm run dev                         # API on http://localhost:4000 (auto-reload)
npm run dev:worker                  # background worker (sends email), in a second terminal
```

Check it's working:

```bash
curl localhost:4000/readyz            # mongo, redis, worker status
curl localhost:4000/v1/config/app
```

### Trying it in the browser

1. Open **http://localhost:4000/docs** (Swagger UI) and **http://localhost:8025** (Mailpit inbox).
2. `GET /v1/legal/terms`: note `version` (the same version applies to the privacy notice right now).
3. `POST /v1/auth/register` with an email, a password of 8+ characters, `dob` (18+) and
   `consents: { termsVersion, privacyNoticeVersion }`. Copy `accessToken` from the response.
4. Click **Authorize** and paste the access token. Swagger keeps it across reloads.
5. The verification code arrives in Mailpit: send it to `POST /v1/auth/email/verify/confirm`.
6. Walk through `PATCH /v1/onboarding/steps/{step}` (the request examples are valid), then
   `POST /v1/onboarding/complete`, and check `GET /v1/me`.
7. Targets: once onboarding is complete, `GET /v1/targets/current` shows calories, macros, water
   and training targets with explanations. Try `POST /v1/targets/preview` with
   `{ "body": { "currentWeightKg": 64 } }` to see what would change, then `GET /v1/targets/history`.
8. Health data: grant consent with `PUT /v1/privacy/consents/health_data_processing`, then
   `PUT /v1/health-profile`. The response includes the safety assessment, and
   `GET /v1/targets/current` adapts (for example, add `"chest_pain": true` and intensity drops to
   low until `"doctorClearance": true`). Withdraw the consent and the health profile, plus every
   target computed from it, is deleted.

Access tokens last 15 minutes; use `POST /v1/auth/refresh` with the refresh token for new ones.

### Fully local stack (no Atlas)

```bash
npm run keys:generate       # once: compose reads the keys from .env
docker compose up --build   # mongo (replica set) + redis + mailpit + migrations + api + worker
```

The compose stack uses its own local MongoDB; from `.env` it only reads the generated keys.

## Scripts

| Script                                                                             | Purpose                                                      |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `npm run dev` / `dev:worker`                                                       | Run API / worker from source with reload (loads `.env`)      |
| `npm run build` · `start` · `start:worker`                                         | Compile to `dist/` and run the compiled output               |
| `npm test`                                                                         | All tests. Redis tests run only when `TEST_REDIS_URL` is set |
| `npm run test:coverage`                                                            | Tests with coverage report (`coverage/`)                     |
| `npm run lint` · `typecheck` · `format` · `format:check`                           | Static checks                                                |
| `npm run migrate:up` · `migrate:down` · `migrate:status` · `migrate:create <name>` | Database migrations                                          |
| `npm run openapi`                                                                  | Regenerate `docs/openapi.json` (CI fails if it's stale)      |
| `npm run keys:generate`                                                            | Append missing dev keys to `.env` (never replaces existing)  |
| `npm run docs:safety`                                                              | Regenerate `docs/safety-rules.md` from the engine            |
| `npm run content:exercises` (`-- --check` to only validate)                        | Import `content/exercises.json` into the `.env` database     |
| `npm run content:nutrition` (`-- --check` to only validate)                        | Import foods and recipes into the `.env` database            |
| `npm run content:nutrition:check`                                                  | Validate `content/foods.json` and `content/recipes.json`     |
| `npm run content:export` (`-- --check` to only list)                               | Write CMS-published content back to `content/*.json`         |
| `npm run admin:create -- --email X --role super_admin [--dob …] [--out FILE]`      | Create or promote a staff account; temporary password once   |
| `npm run analytics:backfill -- --from YYYY-MM-DD [--to …]`                         | Recompute the daily analytics roll-up for a range            |

To also run the Redis and SMTP integration tests locally:

```bash
docker compose up -d redis mailpit
TEST_REDIS_URL=redis://localhost:6379 TEST_SMTP_URL=smtp://localhost:1025 npm test
```

The first test run downloads a MongoDB binary for `mongodb-memory-server` (about 100 MB, cached).
Tests never touch the database in your `.env`.

## Configuration

All variables are validated at startup by [`src/config/env.ts`](src/config/env.ts), and the process exits with a readable report (it never prints values) if something is wrong. See [`.env.example`](.env.example) for the full list with comments. The essentials:

| Variable                     | Required | Notes                                                                                |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `MONGODB_URI`                | yes      | `mongodb+srv://…` (Atlas) or `mongodb://…`                                           |
| `MONGODB_DB_NAME`            | no       | Default `NutriX`                                                                     |
| `REDIS_URL`                  | yes      | `redis://` or `rediss://` (TLS)                                                      |
| `CORS_ORIGINS`               | no       | Comma-separated browser origins (website, admin)                                     |
| `TRUST_PROXY`                | prod     | Number of proxy hops in front of the API, so client IPs (rate limits) are correct    |
| `NODE_ENV`                   | prod     | `production` disables OpenAPI by default and implicit index creation                 |
| `JWT_PRIVATE_KEY`            | yes      | Ed25519 key (base64 PEM) that signs access tokens; `npm run keys:generate` for dev   |
| `DATA_ENCRYPTION_MASTER_KEY` | yes      | 32 bytes, base64. Wraps per-user health data keys. **Losing it loses that data**     |
| `SMTP_URL`                   | yes      | `smtp://localhost:1025` (Mailpit) locally; a provider's `smtps://` URL in production |
| `GOOGLE_OAUTH_CLIENT_IDS`    | no       | Comma-separated OAuth client IDs; empty disables Google Sign-In                      |

## Project layout

```
src/
  server.ts            API entrypoint: connect, listen, graceful shutdown
  worker.ts            Worker entrypoint: BullMQ queues and processors
  app.ts               createApp(deps): middleware order, no I/O (used by tests)
  routes.ts            /v1 router and OpenAPI registry
  config/env.ts        validated configuration
  core/                cross-cutting building blocks
    http/              AppError + codes, problem+json, validateRequest, locale (en/hi)
    middleware/        request logging/IDs, errors, rate limit, security headers/CORS
    db/ redis/ queue/  connections and factories
    openapi/           registry + generator
    lifecycle/         graceful shutdown
  container.ts         composition root: builds services from config + adapters
  core/crypto/         AES-256-GCM envelope encryption, HKDF/HMAC helpers
  engine/              pure fitness engine: energy, body indicators, targets, safety rules, trends
  modules/
    auth/              tokens, sessions, passwords, codes, Google, guards, routes
    users/             user model, roles/permissions, /v1/me
    consents/ legal/   consent ledger, legal documents
    profile/           onboarding steps and fitness profile
    health/            questionnaire, encrypted health profile and safety assessment
    targets/           targets history, current/preview API, localized notes
    security/          per-user data keys (crypto-shredding)
    email/             templates (en/hi), queue outbox, SMTP sender
    system/            health probes, app config, worker heartbeat
legal/en/              DRAFT privacy notice, terms, health disclaimer (need counsel review)
migrations/            migrate-mongo scripts (indexes, seed data)
test/unit|integration  Vitest + Supertest; real MongoDB (in-memory) and Redis
docs/                  architecture, API conventions, deployment, ADRs, openapi.json
```

How a module is structured, and the rules between modules, are in [docs/architecture.md](docs/architecture.md).

## Documentation

- [docs/auth.md](docs/auth.md): accounts, sessions, consent, onboarding and health data, with client integration notes
- [docs/fitness-engine.md](docs/fitness-engine.md): calculations, safety screening and the targets API
- [docs/safety-rules.md](docs/safety-rules.md): generated rule table and limits, for clinical review
- [docs/workouts.md](docs/workouts.md): exercise library, plan builder, validator, progression and offline sync
- [docs/architecture.md](docs/architecture.md): request lifecycle, module pattern, process roles
- [docs/billing.md](docs/billing.md): Premium, Razorpay and Play setup, entitlement rules, receipts, ads
- [docs/cms.md](docs/cms.md): content CMS workflow, roles, validation, media policy, import/export
- [docs/admin.md](docs/admin.md): staff sign-in (TOTP), roles, users, refunds, settings, campaigns, support, analytics, audit
- [docs/api.md](docs/api.md): API conventions (errors, validation, rate limits, localization) and current endpoints
- [docs/deployment.md](docs/deployment.md): Docker image, environments, migrations, production platform, monitoring and alerts, production checklist
- [docs/performance.md](docs/performance.md): load-test assumptions, k6 profile, results and sizing
- [docs/resilience.md](docs/resilience.md): Redis, MongoDB, SMTP, Razorpay and AI failure behaviour
- [docs/security.md](docs/security.md): threat model, scan findings, secrets inventory, pentest recommendation
- [docs/runbooks/](docs/runbooks/README.md): incident response, CERT-In/DPDP breach notification, backup and restore, deploy and rollback, key rotation, playbooks
- [docs/adr/](docs/adr/): architecture decision records

## Security notes

- Never commit `.env`. It's gitignored, and CI runs gitleaks on every push.
- Razorpay live keys (`rzp_live_…`) are refused unless `NODE_ENV=production`. Payment keys and
  webhook secrets are never logged.
- Logs redact credentials and personal data (`src/core/logger.ts`). Add new sensitive field names there.
- Use a dedicated MongoDB user per environment with `readWrite` on its own database only, not an Atlas admin user.
- Keys from `npm run keys:generate` are for development only. Every environment gets its own keys from the secret manager.
- The legal documents in `legal/` are engineering drafts and must be reviewed by counsel before launch.
