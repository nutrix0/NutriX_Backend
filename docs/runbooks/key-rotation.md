# Key and secret rotation

Every secret lives in the platform's secret store (never in the repo, images or logs). Rotate on
a schedule, and **immediately** if a secret may have leaked (then follow
[incident response](incident-response.md)). Record each rotation (who, when, why) in the incident
or change log.

| Secret                          | Schedule       | User impact of rotating                                                |
| ------------------------------- | -------------- | ---------------------------------------------------------------------- |
| MongoDB user password           | 90 days        | None if done as below                                                  |
| `JWT_PRIVATE_KEY`               | 180 days       | None (old key accepted for 15 min); emergency: everyone signs in again |
| `DATA_ENCRYPTION_MASTER_KEY`    | Only if leaked | Large: see below                                                       |
| `RAZORPAY_KEY_SECRET`           | 180 days       | None                                                                   |
| `RAZORPAY_WEBHOOK_SECRET`       | 180 days       | Webhooks fail between the two steps; reconcile covers the gap          |
| SMTP credentials                | 180 days       | Emails queue and retry                                                 |
| `WEB_REVALIDATE_SECRET`         | 180 days       | Website pages refresh on their own schedule meanwhile                  |
| Google Play service account key | 180 days       | None                                                                   |
| `EXPO_ACCESS_TOKEN`             | 180 days       | None                                                                   |
| Staff passwords / TOTP          | On staff exit  | That person only                                                       |

## MongoDB password

1. Atlas → Database Access → create a **new** user (least privilege: `readWrite` on the app
   database only; never `atlasAdmin` for the app).
2. Update `MONGODB_URI` in the secret store; roll the API and worker (rolling deploy).
3. Confirm `/readyz` on every instance and no auth errors in logs for 15 minutes.
4. Delete the old database user. Check Atlas access logs for any use of the old user afterwards.

## JWT signing key (`JWT_PRIVATE_KEY`)

Access tokens live 15 minutes (`ACCESS_TOKEN_TTL_SEC`); refresh tokens are opaque and stored
hashed, so they survive a signing-key change.

Scheduled:

1. Generate a new Ed25519 key (`npm run keys:generate -- --print` on a trusted machine; take only
   `JWT_PRIVATE_KEY` and choose a new `JWT_KEY_ID`, e.g. `k20270601`).
2. Put the **old** public key into `JWT_PREVIOUS_PUBLIC_KEYS`
   (`[{"kid":"<old kid>","publicKey":"<base64 PEM>"}]`), set the new private key and key id, deploy.
3. After 15 minutes (one access-token lifetime) remove the old entry from
   `JWT_PREVIOUS_PUBLIC_KEYS` and deploy again.

Emergency (the private key leaked): skip step 2's previous-key entry, so every access token
signed with the old key is rejected at once. Apps refresh transparently. Also consider revoking
all sessions (Mongo `sessions` collection) if refresh tokens could be affected.

## `DATA_ENCRYPTION_MASTER_KEY`

This key wraps every user's data key (health answers, staff TOTP secrets) **and** is the root of
derived keys (HKDF, `src/core/crypto/keys.ts`) used for keyed hashes. Rotating it is a migration,
not a config change:

- **Wrapped data keys** (`user_keys`): must be re-wrapped with the new key. The wrapper checks the
  stored `masterKeyId`, so set a new `DATA_ENCRYPTION_KEY_ID`. **Not built yet**: a re-wrap job that
  unwraps with the old key and wraps with the new one, user by user, before the old key is removed.
- **Derived keys change**, which breaks lookups of values hashed with the old key:
  - `play-account-id`: the obfuscated account id sent to Google Play. Existing Play purchases would
    no longer match their user → keep the old derivation for existing subscriptions, or re-link.
  - `privacy-subject`: proof-of-erasure records can't be matched to an email any more (keep the
    old key offline to answer "was this account erased?").
  - `admin-recovery-codes`: staff recovery codes stop working → staff generate new ones.
  - `ip-hash`, `login-throttle`, `auth-codes`, `deletion-links`, `admin-mfa-token`,
    `admin-ai-pseudonyms`: short-lived or cosmetic; they simply reset.

If it leaked: treat as Sev 1 with personal data ([breach notification](breach-notification.md)),
build/run the re-wrap job, and plan the derived-key consequences above. Better: move the master
key into a KMS (the `KeyWrapper` interface exists for this) so the raw key never sits in an env var.

## Razorpay

- **API key**: Razorpay Dashboard → API Keys → regenerate; update `RAZORPAY_KEY_ID`/`SECRET`,
  deploy. Checkout fails only for the minutes between regenerating and deploying.
- **Webhook secret**: set the new secret in the Dashboard webhook **and** in
  `RAZORPAY_WEBHOOK_SECRET`, deploy. Deliveries in between fail signature checks (logged, not
  processed); Razorpay retries, and the 6-hourly reconcile job fetches state anyway
  (`POST /v1/admin/billing/reconcile` to run it now).

## SMTP, Expo, Play, website revalidation

Create the new credential at the provider, update the secret, deploy, then revoke the old one.
Emails are queued in BullMQ and retried, so a short gap loses nothing.

## Staff

When someone leaves: Admin → Staff → remove access (ends their admin sessions), then rotate any
shared secrets they could have seen. Their audit trail stays.
