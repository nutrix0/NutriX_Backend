# ADR 0003: Short-lived JWTs with rotating refresh tokens

- Status: Accepted
- Date: 2026-12-22

## Context

The main client is an Android app, which needs long sign-ins without frequent password
prompts. Stolen tokens must be containable, and sign-out must take effect immediately.
The API runs as several stateless replicas.

## Decision

- **Access tokens:** JWTs signed with **EdDSA (Ed25519)** via `jose`. They last 15 minutes and
  carry a `kid` so keys can rotate (`JWT_PREVIOUS_PUBLIC_KEYS`). Verification needs no database
  read.
- **Refresh tokens:** opaque random values whose SHA-256 is stored per session (device).
  - They rotate on every use: an atomic `findOneAndUpdate` swaps the hash.
  - Recent hashes are kept, so presenting an already-rotated token revokes the session (reuse
    detection).
  - Expiry is 30 days sliding, capped at 90 days absolute.
- **Revocation list:** revoked session ids are held in Redis for the access-token lifetime and
  checked by `requireAuth`. That is one Redis `EXISTS` per authenticated request.
- **Rejected alternatives:**
  - Server-side sessions with cookies only: they don't suit the native app.
  - Long-lived JWTs: they can't be revoked.
  - An external identity provider (Firebase Auth, Cognito, Auth0): it adds a paid dependency and
    data residency questions, and NutriX needs custom DPDP consent and age-gating flows anyway.

## Consequences

- Sign-out, password changes and theft detection take effect within one request.
- If Redis is unavailable, authenticated requests fail closed with a 500. Redis is already
  required for rate limiting and readiness.
- Clients must serialise refreshes, because parallel refreshes look like reuse.
