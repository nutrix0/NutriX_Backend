# Privacy: data export and account deletion

NutriX implements two DPDP data rights in the API: **access** (download everything we hold) and
**erasure** (delete the account and all its data). Consents and the right to withdraw them are
covered in [auth.md](auth.md). The design is recorded in
[ADR 0010](adr/0010-account-deletion-and-data-export.md).

## Data export

`GET /v1/privacy/export` (signed in) returns one JSON attachment,
`nutrix-export-YYYY-MM-DD.json`, with `Cache-Control: no-store`.

- **What it contains:** `schemaVersion` (1), `generatedAt`, `account` (email, sign-in methods,
  dates, deletion schedule), `health` (decrypted answers and assessment, only while
  `health_data_processing` is granted; otherwise `null`, because the answers are deleted on
  withdrawal), then one array per collection: `sessions` (devices only), `profile`, `consents`,
  `targets`, `workoutPlans`, `workoutSessions`, `personalRecords`, `mealPlans`, `foodLog`,
  `water`, `bodyMetrics`, `sleep`, `steps`, `badges`, `weeklyReports`,
  `notificationPreferences`, `notifications`, `pushTokens` (masked), `coachConversations`,
  `coachMessages`, `coachMemories`, `coachProposals`, `aiJobs` and `aiUsage` (counts and cost, no
  prompts are stored).
- **What it leaves out:** the `excluded` member lists each collection left out and why (hashes,
  one-time codes, the encryption key, short-lived retry records). Internal fields such as
  `ipHash`, `payloadHash`, token hashes and ciphertext (`…Enc`) are removed everywhere.
- **Limits:** 5 exports per user per rolling 24 hours (`429 RATE_LIMITED` with `Retry-After`),
  plus 20 an hour per IP. Each export is recorded in the audit trail.
- **Streaming:** the file is written section by section from database cursors. If something
  fails part-way, the connection is cut, so the download is visibly broken rather than a
  valid-looking partial file. Retry it.
- Send `X-Client-Platform: android | ios | web` so the audit trail records the channel.

**Web:** fetch with the bearer token and save the response as a blob
(`Content-Disposition` carries the filename). **Android:** download to the cache directory and
share it with `expo-sharing`.

## Deleting an account (signed in)

| Step | Call                                                                        | Notes                                                                          |
| ---- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 1    | `GET /v1/privacy/deletion`                                                  | `{ status: 'none' }` or `{ status: 'scheduled', requestedAt, scheduledFor }`   |
| 2a   | `POST /v1/privacy/deletion { password }`                                    | Accounts with a password (`me.hasPassword`)                                    |
| 2b   | `POST /v1/privacy/deletion/code`, then `POST /v1/privacy/deletion { code }` | Google-only accounts; the code is emailed, valid 15 minutes, resend after 60 s |
| 3    | `DELETE /v1/privacy/deletion`                                               | Cancel any time before erasure starts                                          |

- A successful request returns **202** `{ status: 'scheduled', scheduledFor }` (now + 30 days)
  and **signs out every device, including this one**. Show a confirmation screen, then go to
  sign-in. The user gets an email (en/hi) with the date and how to cancel.
- Wrong passwords: `400 INVALID_CREDENTIALS` (field `body.password`), counting towards the same
  lockout as sign-in (`429 TOO_MANY_ATTEMPTS`). Wrong code: `400 INVALID_CODE`.
- Asking again while scheduled returns the same date and sends nothing new.
- **During the grace period** the user can still sign in. `GET /v1/me`, the sign-in `user` and
  `POST /v1/auth/refresh` carry `deletionScheduledFor`; while it is set, show a persistent banner
  "Your account will be deleted on {date}" with **Cancel deletion**. Reminders and other
  notifications are not sent. "Forgot password" still works, so a user who forgot it can sign
  in and cancel.
- Cancelling returns `{ status: 'none' }` and emails a confirmation. Once the erasure job has
  started on the account, cancelling returns `409 CONFLICT`.

## Deleting an account without the app (public page)

Google Play requires a web URL for deletion requests. The website's `/delete-account` page:

1. `POST /v1/public/deletion-requests { email }`: always `202 { status: 'accepted' }`, whether or
   not an account uses the address. Say "If an account uses this address, we've emailed a link".
2. If one does, it receives a link to `${WEB_BASE_URL}/delete-account/confirm?token=…`, valid once
   for 24 hours. At most 3 links per account per day are sent; requests are also limited to 5 an
   hour per IP.
3. The confirm page shows what will happen and, on the user's click, calls
   `POST /v1/public/deletion-requests/confirm { token }`: `202` with the schedule, exactly as in
   the app, or `400 INVALID_LINK` (expired, used or unknown). Never confirm on page load: mail
   scanners open links.

Set `WEB_BASE_URL` (default `http://localhost:3000`) to the public website origin.

## Erasure

A daily job (`privacy` queue, 22:00 UTC = 03:30 IST) erases every account whose `scheduledFor`
has passed. It can also be run by hand: `services.privacy.runErasure()`. For each account it:

1. claims the deletion (`startedAt`; cancelling is refused from now on);
2. writes the **proof-of-erasure** record (`deletion_records`): HMACs of the user id and email,
   the request, schedule and start dates, and the channel; nothing else is allowed by the
   database validator;
3. revokes every session, then runs the erasure steps: sessions, coach chats, memories and
   proposals, AI jobs and usage, workout plans, sessions and records, meal plans, food and water
   logs, body metrics, sleep and steps, badges, weekly reports, notifications, preferences and
   push tokens, targets, health answers, profile, consents, one-time codes, idempotency records,
   deletion links;
4. **crypto-shreds** the user's data key (`user_keys`), so encrypted health answers that survive
   anywhere, backups included, can never be decrypted;
5. sends a final "your account has been deleted" email and deletes the user;
6. runs the steps again (anything written meanwhile), marks the record `erasedAt`, and deletes the
   `account_deletions` document last.

Every step deletes by user id, so the job is idempotent. If it stops part-way, the
`account_deletions` document is still there and the next run finishes the erasure. After erasure,
the email address can register a new account.

**Coverage is enforced by a test** (`test/integration/privacy.test.ts`): every registered
Mongoose model with a `userId` path must be in the erasure steps, and in the export or in
`EXPORT_EXCLUDED` with a reason. When you add a collection that holds user data, add it to the
erasure list in `src/container.ts` and to the export sections, or the test fails.

## What is kept, and for how long

| Data                                          | Kept                                         | Why                                                                                                                                            |
| --------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `deletion_records`                            | indefinitely (pending counsel)               | proof that an erasure happened; hashes only                                                                                                    |
| `privacy_audit_events`                        | 3 years (TTL)                                | record of data-rights requests; keyed by the same hash, never the user id                                                                      |
| `payments`, `subscriptions`                   | 8 years (pending counsel; not yet automated) | accounting and tax records; `userId` removed, purchase token deleted, only a peppered hash left. See [billing.md](billing.md#account-deletion) |
| Redis counters (AI quotas, revoked token ids) | expire within days                           | internal ids only; not worth a separate erasure step                                                                                           |
| Backups                                       | per the backup schedule (docs/deployment.md) | encrypted fields are unreadable after crypto-shredding; other fields age out with the backups                                                  |

The hashes use a pepper derived from `DATA_ENCRYPTION_MASTER_KEY`. Rotating that key must keep
the old one available, or older records can no longer be matched by email.

## Open items for counsel

- The 30-day grace period and the retention of deletion records, audit events and backups.
- Whether consent records should be kept (as proof of lawful processing) rather than erased.
- Hindi wording of the deletion emails.
