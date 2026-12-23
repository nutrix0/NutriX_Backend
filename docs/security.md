# Security

Status as of Phase 11 (December 2026). Scans ran against the isolated test stack only
(`scripts/test-stack.sh`), never against Atlas, Razorpay or any external service.

## Threat model (summary)

**What we protect**: health questionnaire answers and safety assessments (sensitive personal
data), body metrics, food/workout logs, account identity (email, date of birth), payments and
entitlements, staff access, and the AI budget.

| Actor / threat                                   | Main controls                                                                                                                                                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account takeover (credential stuffing, guessing) | argon2id passwords; per-IP sign-in limits and per-account lockout (fail closed if Redis is down); refresh-token rotation with reuse detection; revocation list; Google sign-in with verified ID tokens     |
| One user reading another's data (IDOR)           | Every query scoped by the token's user id; ids from other users answer 404 (tested)                                                                                                                        |
| Staff misuse / compromised staff account         | Separate staff sign-in with mandatory TOTP MFA and short admin sessions; per-permission roles; step-up for sensitive changes; hash-chained audit log; staff can't see passwords or health answers in clear |
| Database theft or backup leak                    | Health answers encrypted per user (AES-256-GCM, wrapped data keys); IPs and codes stored as keyed hashes; Atlas encryption at rest and TLS                                                                 |
| Forged payments / entitlement fraud              | Razorpay HMAC webhook signatures over raw bytes, Play RTDN OIDC tokens, AdMob SSV ECDSA; state always re-fetched from the provider; de-duplicated events                                                   |
| Abuse and floods                                 | Cloudflare WAF and rate limiting; Redis-backed global and per-route limits; body size and item limits; idempotency keys on syncs                                                                           |
| AI cost and safety abuse                         | AI off without a key; per-user quotas; daily budget breaker (fails closed); kill switch; safety screens                                                                                                    |
| Secrets leakage                                  | Secrets only in the platform secret store; production config validation; log redaction; gitleaks in CI                                                                                                     |
| Supply chain                                     | Lockfile installs (`npm ci`), `npm audit` and Trivy in CI, minimal runtime image without package managers                                                                                                  |

## Findings and status

### Dynamic scan: OWASP ZAP (zaproxy/zap-stable)

- **Baseline** (passive, spider from `/docs/`): 0 FAIL, 9 WARN, 59 PASS.
- **API scan** (active, all 216 operations imported from `docs/openapi.json`, with a signed-in
  user's bearer token): 0 FAIL, 4 WARN, 117 PASS. No 500s were produced.

| Finding                                                        | Where                 | Status                                                                                                                                          |
| -------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Permissions-Policy header not set                              | all API responses     | **Fixed**: `Permissions-Policy` denies every browser feature                                                                                    |
| `Server: nginx/<version>` / nginx version known vulnerable     | test-stack nginx only | **Fixed in the test stack** (`server_tokens off`); production LB is the platform's / Cloudflare's                                               |
| Server error (503) on `POST /v1/webhooks/play-rtdn`            | test stack            | **Accepted**: Play billing isn't configured on the stack; deliberate 503                                                                        |
| CORP `same-site` (ZAP prefers `same-origin`)                   | all API responses     | **Accepted**: website and admin on sibling subdomains read the API                                                                              |
| COEP missing                                                   | API responses         | **Accepted**: JSON API, no documents to isolate                                                                                                 |
| Vulnerable JS library, CSP without fallback, cacheable content | `/docs` (Swagger UI)  | **Accepted**: `OPENAPI_ENABLED` is off in production; public content is cacheable by design; signed-in responses send `Cache-Control: no-store` |
| Timestamp disclosure                                           | JSON bodies           | False positive (dates are data)                                                                                                                 |

### Dependencies and image

| Check                                  | Result                                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `npm audit --omit=dev` (and full tree) | 0 vulnerabilities                                                                                                               |
| Trivy, image at start of Phase 11      | 40 HIGH/CRITICAL: 37 in npm's own bundled packages (1 CRITICAL), 3 in Alpine busybox                                            |
| Trivy, image now                       | **0** MEDIUM/HIGH/CRITICAL: npm/npx/yarn/corepack removed from the runtime, `apk upgrade` in the build                          |
| Trivy config (Dockerfile)              | 0 HIGH/CRITICAL                                                                                                                 |
| Image                                  | non-root (`node`, uid 1000), app files root-owned and read-only to the process, no dev dependencies, healthcheck, tini as PID 1 |

CI now builds the image and fails on fixable HIGH/CRITICAL vulnerabilities and Dockerfile
misconfigurations (`.github/workflows/ci.yml`, job `docker`).

### Authorization review

`test/integration/authz-coverage.test.ts`:

- The Express route table and the OpenAPI document match exactly (every route documented, every
  documented operation exists).
- Every operation either is on an explicit **public allowlist** (31 operations: probes, app
  config, sign-in/registration/password and staff sign-in steps, legal documents, the
  questionnaire, public content, plans, ad config, public deletion requests and the three
  signature-verified webhooks) or answers **401** to anonymous callers. The allowlist must equal
  the set of operations documented without security, so adding a public route is a reviewed
  decision.
- Forged, unsigned (`alg: none`) and malformed tokens get 401.
- Every staff route (except sign-in and invite acceptance) refuses a normal user and a staff-role
  token without an MFA-verified admin session (`MFA_REQUIRED`).
- IDOR spot checks: a second user gets 404 for the first user's session (revoke), meal plan and
  shopping list, workout plan (read, delete), workout session (read, delete), food log entry
  (delete), support ticket (read, reply) and payment receipt; the first user's data is unchanged.

### Headers

`helmet` plus additions, verified on the stack and in `test/integration/http.test.ts`:
`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, HSTS (1 year,
subdomains), `X-Content-Type-Options: nosniff`, `X-Frame-Options`, `Referrer-Policy: no-referrer`,
`Cross-Origin-Resource-Policy: same-site`, `Cross-Origin-Opener-Policy: same-origin`,
`Permissions-Policy`, no `X-Powered-By`; signed-in responses `Cache-Control: no-store`. CORS only
for the configured origins.

### Secrets in git

gitleaks v8.30.1 over the **full history** (15 commits): no leaks. Working-tree folders (`src`,
`test`, `scripts`, `docs`, `load`, CI and compose files) scanned too: no leaks. `.env*` files are
gitignored; CI runs gitleaks on every push.

### Configuration (production fails fast)

With `NODE_ENV=production` the API refuses to start, listing every problem without echoing
secrets, when: required secrets are missing; CORS origins are not https, are localhost or `*`;
site URLs are not public https; `TRUST_PROXY` isn't set explicitly; the sender domain is `.local`;
pretty logs are on; Razorpay has no webhook secret; Play has no RTDN audience; the default
development encryption key id is still in use; a revalidation URL has no secret
(`src/config/env.ts`, `test/unit/env.test.ts`).

### Logging

Structured JSON (pino) with redaction of authorization headers, cookies, passwords, tokens,
email, phone, date of birth, secrets, connection strings, keys and questionnaire answers; request
ids on every line. Logs do contain client IPs (required for CERT-In incident handling).

## Secrets inventory

| Secret                                           | Used by           | Where it lives                       | Rotation                                         |
| ------------------------------------------------ | ----------------- | ------------------------------------ | ------------------------------------------------ |
| `MONGODB_URI` (DB user password)                 | API, worker, jobs | Platform secret store                | 90 days; new Atlas user, deploy, delete old      |
| `REDIS_URL` (password)                           | API, worker       | Secret store                         | 180 days or on staff exit                        |
| `JWT_PRIVATE_KEY` (Ed25519)                      | API, worker       | Secret store                         | 180 days, overlap via `JWT_PREVIOUS_PUBLIC_KEYS` |
| `DATA_ENCRYPTION_MASTER_KEY`                     | API, worker       | Secret store + offline escrow        | Only if leaked (migration; see below)            |
| `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | API, worker       | Secret store                         | 180 days                                         |
| `SMTP_URL` credentials                           | Worker            | Secret store                         | 180 days                                         |
| `PLAY_SERVICE_ACCOUNT_JSON`                      | API, worker       | Secret store                         | 180 days (new key in Google Cloud, delete old)   |
| `WEB_REVALIDATE_SECRET`                          | API, website      | Both secret stores                   | 180 days                                         |
| `EXPO_ACCESS_TOKEN` (optional)                   | Worker            | Secret store                         | 180 days                                         |
| `ANTHROPIC_API_KEY` (optional)                   | API, worker       | Secret store                         | 90 days; Console spend limit as second guard     |
| Staff passwords and TOTP                         | Staff             | Users' own managers / authenticators | On exit; re-invite to reset MFA                  |

Procedures: [runbooks/key-rotation.md](runbooks/key-rotation.md).

**`DATA_ENCRYPTION_MASTER_KEY` and the HMAC pepper.** The master key wraps every per-user data
key **and** is the HKDF root of the keyed hashes (`src/core/crypto/keys.ts`): IP hashes, login
lockout keys, auth and deletion codes, staff MFA and recovery codes, AI pseudonyms, the Play
obfuscated account id and the privacy-subject hash in proof-of-erasure records. Changing it means
re-wrapping every data key (a re-wrap job, **not built yet**) and accepting that derived hashes
change: Play purchases no longer match their user unless the old derivation is kept, erasure
records can no longer be matched to an email, staff recovery codes must be reissued, and
short-lived codes and lockouts reset. Keep every master key that was ever live in offline escrow
for as long as backups made with it exist. Moving key wrapping into a KMS (the `KeyWrapper`
interface exists for it) is recommended before scale.

## Known gaps

- **Per-user rate limiting** for signed-in traffic (CGNAT on Indian mobile networks): see
  [performance.md](performance.md#rate-limits-under-the-load-profile).
- **Revocation list fails open** during a Redis outage (≤ 15 min exposure for revoked access
  tokens); a deliberate availability trade-off, documented in [resilience.md](resilience.md).
- **Master-key re-wrap job** not built (needed only if the master key leaks).
- No WAF or bot rules are configured yet (Cloudflare setup is a launch task).
- ZAP active scanning can't judge business logic (refund flows, coach proposal approval,
  campaign targeting); covered by tests, but not by an independent reviewer.

## Recommendation: third-party penetration test before launch

Before opening sign-ups, commission an independent penetration test of the API, website, admin
dashboard and Android app (CERT-In-empanelled auditor recommended for Indian regulatory
credibility), scoped to: authentication and session handling, staff MFA and permissions, IDOR
across all user resources, payment and entitlement flows (Razorpay and Play), webhook handling,
the AI coach (prompt injection, data leakage between users), privacy export/deletion, and the
mobile app's local storage. Fix all high/critical findings and re-test before launch; repeat
yearly and after major changes. **Needs counsel / founders**: auditor selection and whether
DPDP or sector rules require a formal audit report.
