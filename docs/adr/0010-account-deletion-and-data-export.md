# ADR 0010: Account deletion with a grace period, resumable erasure, streamed export

- Status: accepted
- Date: 2026-12-31

## Context

DPDP gives users the right to access their data and to have it erased. Google Play requires
in-app account deletion **and** a public web page where people who no longer have the app can
ask for it. Deletion must be hard to trigger by accident or by someone holding an unlocked phone,
reversible for a short while, and complete: a collection added in a later phase must not be
forgotten. Health answers are encrypted with a per-user key (ADR 0004).

## Decisions

1. **30-day grace, then hard delete.** A request creates one `account_deletions` document
   (`scheduledFor = now + 30 days`) and sets the user to `pending_deletion`. Every session is
   revoked. Signing in during the grace period still works so the user can cancel; `/me`, sign-in
   and refresh carry `deletionScheduledFor`. Notifications and reminders stop (they only go to
   `active` users).
2. **Re-authentication.** The signed-in request needs the password (wrong guesses count towards
   the sign-in lockout). Google-only accounts confirm with a 6-digit emailed `delete_account` code
   from the existing code machinery. The public flow proves control of the mailbox with a
   single-use, 24-hour link whose token is stored only as an HMAC.
3. **Enumeration resistance.** `POST /v1/public/deletion-requests` always answers `202` with the
   same body; at most 3 links per account per day are sent, plus an IP limit.
4. **Erasure is a list of idempotent steps.** The daily job claims a due deletion (`startedAt`,
   after which cancelling is refused), writes the proof-of-erasure record, then runs every
   module's `deleteForUser` (or a direct `deleteMany` by user id), destroys the user's data key
   (crypto-shredding, so encrypted copies in backups become unreadable), deletes the user, runs
   the steps a second time to catch anything written meanwhile, and removes the
   `account_deletions` document **last**. A crash at any point leaves that document in place, and
   the next run finishes the job.
5. **Coverage is tested, not remembered.** A test lists every registered Mongoose model with a
   `userId` path and fails unless its collection is in the erasure steps, and unless it is in the
   export or in `EXPORT_EXCLUDED` with a reason.
6. **No identifiers after erasure.** `deletion_records` and `privacy_audit_events` hold only
   HMACs of the user id and email (pepper derived from the master key), dates and the channel.
   The database validator rejects any other field. This lets us prove an erasure happened and
   answer "was this address's account deleted?" without keeping personal data.
7. **Streamed export.** `GET /v1/privacy/export` writes one JSON document section by section from
   cursors, honouring socket backpressure, so a large account never sits in memory. Internal
   fields (hashes, ciphertext, ip hashes) are dropped; health answers are exported decrypted only
   while health consent is granted; push tokens are masked. 5 exports per rolling day, audited.

## Consequences

- Erasure is not instant: up to 30 days plus one daily run. The privacy notice must say so
  (counsel to confirm the period and the retention of consent and audit records).
- Redis keys tied to a user (AI quota counters, revocation entries) are not deleted by the job;
  they hold no personal data beyond an internal id and expire on their own within days.
- Changing `DATA_ENCRYPTION_MASTER_KEY` changes the pepper, so older deletion records can no
  longer be matched by email. Key rotation must keep the previous key for this purpose.
- If the export fails mid-stream the connection is cut, so the client sees a broken download
  rather than a valid-looking partial file.
