# Admin core (Phase 10)

The staff dashboard API: staff sign-in with an authenticator app, user support, subscriptions and
refunds, AI costs, runtime settings and feature flags, notification campaigns, support tickets,
analytics, staff management, and an append-only audit log. Content (exercises, foods, recipes,
badges) is the CMS, documented in [cms.md](cms.md).

Everything lives under `/v1/admin/*` (plus `/v1/auth/mfa/*` for the second sign-in step). The
OpenAPI document (`/v1/openapi.json`, tags starting with "Admin:") is the reference for request and
response shapes; this page explains the rules.

## Roles and permissions

Routes check permissions, never role names (`src/modules/users/roles.ts`):

| Permission             | support | content_manager | analyst | admin | super_admin |
| ---------------------- | :-----: | :-------------: | :-----: | :---: | :---------: |
| `users:read`           |    ✓    |                 |         |   ✓   |      ✓      |
| `users:pii:read`       |         |                 |         |   ✓   |      ✓      |
| `users:write`          |         |                 |         |   ✓   |      ✓      |
| `roles:write`          |         |                 |         |       |      ✓      |
| `subscriptions:read`   |    ✓    |                 |         |   ✓   |      ✓      |
| `subscriptions:refund` |         |                 |         |   ✓   |      ✓      |
| `ai:costs:read`        |         |                 |    ✓    |   ✓   |      ✓      |
| `config:write`         |         |                 |         |   ✓   |      ✓      |
| `support:tickets`      |    ✓    |                 |         |   ✓   |      ✓      |
| `analytics:read`       |         |                 |    ✓    |   ✓   |      ✓      |
| `audit:read`           |         |                 |         |   ✓   |      ✓      |
| `content:write`        |         |        ✓        |         |   ✓   |      ✓      |
| `content:publish`      |         |                 |         |   ✓   |      ✓      |

The role is read from the database on every admin request, so a role change applies at once (and
ends the person's sessions). The test suite checks every admin route against every role
(`test/integration/admin.test.ts`, built from `adminRouteTable()`).

## Staff sign-in

Two-step verification is mandatory for every role other than `user`. It uses TOTP (RFC 6238:
SHA-1, 6 digits, 30-second steps, one step of clock drift either way), implemented with Node's
`crypto`, with no third-party library.

1. `POST /v1/admin/auth/login {email, password}` →
   `{mfaRequired: true, mfaToken, expiresAt, enrolmentRequired, passwordChangeRequired}`.
   A non-staff account gets the same `401 INVALID_CREDENTIALS` as a wrong password, so the endpoint
   doesn't reveal who is staff. Repeated failures lock the account's staff sign-in for a while.
2. If `passwordChangeRequired` (a bootstrap account): `POST /v1/auth/mfa/password {mfaToken, newPassword}`.
   This returns a fresh challenge.
3. If `enrolmentRequired`: `POST /v1/auth/mfa/enrol {mfaToken}` → `{secret, otpauthUri}`. Show the
   URI as a QR code. Until it is confirmed, calling enrol again replaces the secret.
4. `POST /v1/auth/mfa/verify {mfaToken, code}` (or `{mfaToken, recoveryCode}`) → tokens and
   `staff` (role, permissions, session limits). On the first confirmation it also returns
   `recoveryCodes`: ten single-use codes, shown once.

Rules:

- **Secrets and codes.** The TOTP secret is encrypted with the account's field key (the same
  envelope encryption as health data). Recovery codes are stored only as peppered SHA-256 hashes.
- **Replays.** A code is accepted only for a time step later than the last one used, so the same
  code can't be used twice, even within its 30 seconds. Wrong codes count towards a lockout.
- **The mfaToken.** It is an HS256 JWT valid for 10 minutes. It proves the password step only and
  can't call any API.
- **Admin sessions.** A normal session (refresh with `POST /v1/auth/refresh` as usual) is paired
  with an `admin_sessions` record holding the authentication methods (`pwd` + `otp`/`recovery`).
  Every `/v1/admin/*` route requires that record:
  - a token from the ordinary app sign-in gets `401 MFA_REQUIRED`;
  - after 30 minutes without a request, or 8 hours after sign-in, the session ends with
    `401 ADMIN_SESSION_EXPIRED`.
- **Step-up.** Revealing PII, refunds, role changes, scheduling a deletion, staff invites and
  removal, settings changes and rollback, and replacing recovery codes all need a fresh code
  within 5 minutes. Without one they return `403 STEP_UP_REQUIRED`.
  - Get one with `POST /v1/admin/step-up {code}`; the sign-in code counts for its first 5 minutes.
  - `GET /v1/admin/me` shows `stepUpValidUntil`.
- **Own session.** `POST /v1/admin/recovery-codes` (step-up) replaces your recovery codes;
  `POST /v1/admin/logout` ends this admin session.

### First super admin

```bash
npm run admin:create -- --email ops@example.com --role super_admin --dob 1990-01-31
```

This creates the account, or promotes an existing one (then `--dob` isn't needed). It prints a
random temporary password once; use `--out FILE` to write it to a file with mode 600 instead. The
first sign-in must set a new password, then enrol an authenticator app. Re-running the command
resets the password and the TOTP enrolment, which is how a locked-out admin is recovered. The
command writes an audit entry.

### Inviting staff

`POST /v1/admin/staff/invites {email, role, reason}` (super admin, step-up) emails a single-use link
to `ADMIN_BASE_URL/invite?token=…`, valid for 72 hours. The admin site posts
`POST /v1/admin/auth/invite/accept {token, password, dob?}`:

- `dob` is needed only when the email has no NutriX account yet (18+);
- an existing account keeps its data and gets the role.

The person then signs in and enrols TOTP. `GET /v1/admin/staff` lists staff and pending
invitations. `DELETE /v1/admin/staff/invites/{id}` withdraws an invitation. `DELETE /v1/admin/staff/{id}`
removes access: the role goes back to `user` and the person is signed out everywhere.

## Users

- **Search.** `GET /v1/admin/users?q=` matches an **exact** email or user id only. There is no
  partial search over personal data. Filters: `role`, `status`, `tier` (free/premium), `createdFrom`,
  `createdTo`. Pagination is by cursor (`nextCursor`).
- **Detail.** `GET /v1/admin/users/{id}` returns:
  - the profile summary;
  - onboarding progress;
  - entitlement and grants;
  - active sessions (platform and times only);
  - consents;
  - the deletion date, if one is scheduled;
  - activity counts (food logs, workouts, coach messages…).

  Email and name are masked (`pr•••@e•••.com`). Health data (health profile, body metrics, log
  contents) is never returned.

- **Reveal.** `POST /v1/admin/users/{id}/reveal {reason}` returns the unmasked email, name and date
  of birth (there is no phone number on accounts). It needs `users:pii:read` and step-up, and is
  audited with the reason.
- **Suspend.** `POST …/suspend {reason}` and `…/unsuspend {reason}`. A suspended account can't sign
  in or refresh, and every session is revoked. Super admins and your own account can't be suspended.
- **Force sign-out.** `POST …/logout {reason}` signs the user out on every device.
- **Premium grants.** `POST …/premium {endsAt, reason}` gives Premium with source `grant`;
  `DELETE …/premium/{grantId} {reason}` ends it now. The grant must belong to that user.
- **Role.** `PUT …/role {role, reason}` needs `roles:write` (super admin only) and step-up. The last
  active super admin can't be demoted, and you can't demote yourself.
- **Deletion.** `POST …/deletion {reason}` (step-up) runs the normal privacy flow on the user's behalf:
  - 30-day grace, sign-out everywhere, renewals stopped;
  - the user gets the email with its cancel link;
  - the deletion is recorded with channel `staff`.

## Subscriptions and payments

- `GET /v1/admin/subscriptions` (filters `provider`, `status`, `planId`, `userId`) and
  `GET /v1/admin/subscriptions/{id}` (with its payments and Razorpay webhook events) cover both
  Razorpay and Google Play.
- `GET /v1/admin/payments` (`provider`, `status`, `userId`, `from`, `to`) and
  `GET /v1/admin/payments/{id}` include `refundablePaise`.
- **Refunds.** `POST /v1/admin/payments/{id}/refund {amountPaise?, reason}` needs
  `subscriptions:refund` and step-up. It refunds a Razorpay payment in full (omit the amount) or in
  part, at least ₹1. Google Play refunds are made in Play Console. The audit entry records the
  refunded amount before and after.
- **Reconcile.**
  - `POST /v1/admin/subscriptions/{id}/reconcile` re-fetches one subscription from its store.
  - `POST /v1/admin/billing/reconcile` runs the 6-hourly reconciliation now.

## AI costs and settings

`GET /v1/admin/ai/usage?from&to` returns, from the `ai_usage` ledger:

- calls and cost (micro-USD) per UTC day;
- per feature and model, with token totals;
- the top 20 users as stable pseudonyms (`u_…`, an HMAC of the id), never ids;
- `status`:
  - `configured`: false while there is no `ANTHROPIC_API_KEY`, and the dashboard shows AI as off;
  - the kill switch, today's spend against the budget, and the model routing.

Quotas, the daily budget, model prices and routing are settings (below). Their defaults come from
the code and `.env` (`AI_DAILY_BUDGET_USD`, `AI_MODEL_DEFAULT`, `AI_MODEL_ESCALATION`).

## Settings and feature flags

A typed registry (`src/modules/admin/config.service.ts`). Each key has a Zod schema, a default and a
version history:

| Key                         | Value                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------- |
| `app.android.minVersion`    | `"1.4.0"`: older builds must update                                                   |
| `app.android.latestVersion` | `"1.5.0"`: older builds may show an update prompt                                     |
| `app.maintenance`           | `{enabled, message: {en, hi?} \| null}`                                               |
| `features.flags`            | `{flag_name: true}`, sent to the apps as `features` in `GET /v1/config/app`           |
| `ads.settings`              | `{enabled, placements: {today_banner: …}, maxPerScreen, minRefreshSeconds}`           |
| `billing.display`           | `{highlightPlanId}`, sent as `highlightPlanId` in `GET /v1/billing/plans`             |
| `ai.killSwitch`             | `true` turns every AI feature off at once, as if no key were configured               |
| `ai.dailyBudgetUsd`         | Daily spend limit                                                                     |
| `ai.quotas`                 | Per tier and feature: `[{bucket, period: day\|week\|month, limit}]`                   |
| `ai.prices`                 | Micro-USD per million tokens by model (input, output, cache write/read, long context) |
| `ai.routing`                | `{default, escalation}`: the models the env defaults are routed to                    |

Endpoints:

- `GET /v1/admin/config` returns each key with its value, default, version and JSON Schema, so the
  dashboard can build forms.
- `PUT /v1/admin/config/{key} {value, reason, expectedVersion?}` (step-up) validates and stores the
  value as the next version. With `expectedVersion` it returns 409 if someone else changed it
  meanwhile.
- `GET …/{key}/history` lists earlier versions.
- `POST …/{key}/rollback {version, reason}` restores an older value as a new version; history is
  never rewritten.

Values are cached for 15 seconds per process. Ads settings can only switch ads off: Premium users
and ad-free screens never get ads, whatever the setting.

## Notification campaigns

| Endpoint                                 | Purpose                                                     |
| ---------------------------------------- | ----------------------------------------------------------- |
| `POST /v1/admin/campaigns`               | Create a draft: `title`/`body` in en (hi optional), segment |
| `PATCH /v1/admin/campaigns/{id}`         | Edit a draft                                                |
| `POST /v1/admin/campaigns/dry-run`       | `{targeted, pushEligible}` for a segment, right now         |
| `POST /v1/admin/campaigns/{id}/schedule` | Send now, or at `scheduledFor`                              |
| `POST /v1/admin/campaigns/{id}/cancel`   | Stops a send between batches                                |
| `GET /v1/admin/campaigns` · `/{id}`      | List; delivery counts                                       |

The rules:

- **Segment.**
  - `tiers` (free/premium), `locales` (en/hi);
  - `inactiveDays` (no sign-in or token refresh for N days);
  - `onboardingIncomplete`.

  Only active, non-staff accounts are included.

- **Channels.** Everyone in the segment gets an in-app inbox item.
  - A **promotional** campaign pushes only to people who turned on the `offers` category (off by
    default) **and** gave the `marketing_push` consent. Everyone else gets the inbox item without a
    push.
  - An announcement pushes to people who enabled push for `announcements`.
  - Quiet hours defer pushes, as for every notification.
- **Sending.**
  - The worker's `admin` queue sends in batches of 200, pausing 1 second between batches; that
    pause is the rate limit.
  - Each batch records a cursor, so a crashed send resumes where it stopped.
  - One notification per user per campaign (dedup key), so re-running is safe.
  - Scheduled campaigns are picked up every 5 minutes.

## Support and feedback

User side (signed in, rate limited):

| Endpoint                                 | Notes                                                              |
| ---------------------------------------- | ------------------------------------------------------------------ |
| `POST /v1/support/tickets`               | `{subject, message, category}`: 20/hour, 10 open at most           |
| `GET /v1/support/tickets` · `/{id}`      | Your requests; staff internal notes are never included             |
| `POST /v1/support/tickets/{id}/messages` | `{message}`: reopens the request; closed ones refuse               |
| `POST /v1/feedback`                      | `{rating 1–5, message?, screen?, appVersion?, platform?}`: 10/hour |

Staff side (`support:tickets`):

| Endpoint                                       | Purpose                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /v1/admin/support/tickets`                | Queue (`status`, `category`, `assigneeId`, `unassigned`, `userId`), counts by status |
| `GET /v1/admin/support/tickets/{id}`           | One ticket, with every message and internal note                                     |
| `POST /v1/admin/support/tickets/{id}/assign`   | `{assigneeId \| null}`                                                               |
| `POST /v1/admin/support/tickets/{id}/messages` | `{body, internal?, status?}`                                                         |
| `POST /v1/admin/support/tickets/{id}/status`   | Change the status                                                                    |
| `GET /v1/admin/feedback`                       | Feedback, with the 30-day average rating                                             |

A staff reply sets the status to `pending_user` and tells the user by email and with an inbox item
in the `support` category. An internal note does neither.

## Analytics

The worker rolls up one row per India-time day into `analytics_daily` at 00:40 IST: yesterday, and
the day before for late events. The roll-up holds aggregates only; the collection's validator
rejects anything else.

| Metric                                                       | Meaning                                                                                  |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `dau` · `wau` · `mau`                                        | Distinct accounts active that day / 7 / 30 days (sign-in or refresh)                     |
| `registrations`                                              | New accounts                                                                             |
| `funnel_basics` … `funnel_lifestyle` · `onboardingCompleted` | Of that day's registrations, how many finished each step; onboardings completed that day |
| `conversions`                                                | Accounts whose first paid subscription started that day                                  |
| `premiumSubscriptions` · `mrrPaise`                          | Active at the end of the day; MRR = monthly + yearly ÷ 12, in paise                      |
| `churnedSubscriptions` · `churnRatePct`                      | Ended that day (cancelled/expired), as a share of those active at the start              |
| `refunds` · `refundedPaise`                                  | Payments with refunds updated that day                                                   |
| `aiMessages` · `aiCalls` · `aiSpendMicroUsd`                 | Successful coach replies; all AI calls; their cost                                       |
| `mealPlansGenerated` · `workoutPlansGenerated`               | Plans created                                                                            |
| `logs` · `logsPerActiveUser`                                 | Food, water, workouts, weight, sleep and steps logged; per DAU                           |

Test purchases are excluded from the subscription numbers.

- `GET /v1/admin/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD&metrics=dau,mrrPaise` returns the series,
  at most 400 days. `missingDays` lists days not rolled up yet.
- `npm run analytics:backfill -- --from 2026-12-01 [--to …]` recomputes a range; each day is
  overwritten.

Daily activity is recorded in `activity_days`: one row per account per active day, kept 400 days,
plus `users.lastActiveAt`. These rows are erased with the account and included in its data export.

## Audit log

Every admin write is recorded in `audit_log`. The route table refuses to answer a write that
didn't produce an audit entry. Each entry holds:

- `seq`, the time, actor id and role, action, target type and id;
- the reason and request id;
- the actor's IP as a keyed hash;
- `changes: {before, after}`, with personal data and secrets replaced by `[redacted]` (emails,
  names, dates of birth, tokens, codes, hashes…).

Entries are hash-chained: each stores the SHA-256 of its canonical form, including the previous
entry's hash. Editing or deleting an entry breaks the chain from that point.

- `GET /v1/admin/audit` (`actorId`, `action`, `targetType`, `targetId`, `from`, `to`, `cursor`) lists
  entries, newest first.
- `GET /v1/admin/audit/verify` recomputes the chain and reports `brokenAtSeq`.

The CMS records its transitions in the same log. The user-facing privacy trail
(`privacy_audit_events`: exports, deletion requests) stays separate and keyed by a pseudonymous
subject hash, because it must outlive the account. The admin log links to it through the
`user.deletion_scheduled` entries.

The log uses `actorId`/`targetId` rather than `userId`. It isn't erased with an account, because
it is evidence of what staff did, and it holds no personal data beyond ids.

## Collections

| Collection                          | Contents                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `staff_security`                    | Encrypted TOTP secret, last used step, recovery code hashes, password-change flag |
| `admin_sessions`                    | Methods used, MFA and step-up times, idle and absolute expiry (TTL)               |
| `staff_invites`                     | Hashed token, role, expiry                                                        |
| `audit_log`                         | The audit trail (see above)                                                       |
| `system_config_history`             | Settings versions                                                                 |
| `notification_campaigns`            | Campaign content, segment, status, cursor, delivery counts                        |
| `support_tickets` · `feedback`      | Support requests and in-app feedback                                              |
| `activity_days` · `analytics_daily` | Daily activity and the daily aggregates                                           |
| `admin_counters`                    | Ticket numbers                                                                    |

Migration `20270101100000-admin` creates these with validators and indexes. It also widens the
privacy validators with the `staff` deletion channel, and the notification validators with the
`support`, `announcements` and `offers` categories. Erasure and export cover every collection that
holds a user id (`test/integration/privacy.test.ts`): staff security data and admin sessions are
erased but not exported.
