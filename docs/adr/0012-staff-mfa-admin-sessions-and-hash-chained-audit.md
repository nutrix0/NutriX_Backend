# ADR 0012: Staff MFA, admin-scoped sessions and a hash-chained audit log

- Status: accepted
- Date: 2026-12-23

## Context

Phase 10 gives staff an admin dashboard that can see personal data, refund money, change roles and
settings, and message every user. The app's sign-in (email + password or Google, 30-day rotating
sessions) is the wrong strength for that. It also needs a record of what staff did that staff can't
quietly edit.

## Decision

1. **TOTP for every staff role, implemented in-house.**
   - The algorithm is RFC 6238 on Node's `crypto`: about 60 lines, tested against the RFC
     vectors. A dependency would add supply-chain risk for very little code.
   - Ten single-use recovery codes, stored as peppered hashes.
   - The secret is encrypted with the account's field key.
   - A code is accepted only for a step later than the last used one (replay protection).
2. **A separate staff sign-in, `POST /v1/admin/auth/login`.**
   - It returns an `mfaToken` (10 minutes) instead of tokens, then `POST /v1/auth/mfa/verify`.
   - The app's `/v1/auth/login` is unchanged, so staff can still use the app as themselves, but
     those sessions can't reach admin routes.
   - The staff login answers non-staff exactly like a wrong password.
3. **Admin sessions are ordinary sessions plus an `admin_sessions` record.**
   - The record holds the methods used, MFA and step-up times, 30-minute idle and 8-hour absolute
     limits.
   - Refresh tokens rotate as usual. The guard checks the record and the database role on every
     admin request, so a role change or removal applies immediately rather than after the 15-minute
     access token.
   - **Step-up:** a fresh code within 5 minutes guards the irreversible or sensitive actions.
4. **One route table.**
   - Every admin route is declared once, with its permission, step-up flag, schemas and handler.
   - The table mounts the routes, generates their OpenAPI and drives the authorization test
     matrix.
   - A write handler must return an audit spec; the router records it and fails the request if it
     is missing.
5. **The audit log is append-only and hash-chained.**
   - Each entry holds the SHA-256 of its canonical JSON, including the previous hash, under a
     sequence number with a unique index (concurrent writers retry).
   - `before`/`after` are redacted by key name (email, name, dob, token, code, hash…) before
     storing.
   - A verify endpoint recomputes the chain.
   - The log keys on `actorId`/`targetId`, so it is kept when an account is erased, and holds no
     personal data beyond ids.

## Consequences

- Someone with direct database write access can still rewrite the whole chain from a point onward.
  The chain makes tampering detectable, not impossible; anchoring the head hash externally (for
  example in a daily log line) would close that, and is left for operations.
- Losing an authenticator and every recovery code needs a super admin to re-run
  `npm run admin:create` for that account, which resets enrolment (and is audited).
- Runtime settings (AI quotas, budget, prices, routing, ads, feature flags) moved to a typed
  registry with version history. Code and `.env` values are now defaults only.
