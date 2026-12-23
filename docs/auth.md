# Accounts, sessions, consent and onboarding (Phase 2)

How sign-in, privacy consent, onboarding and health data work on the backend, and how the
Android app, website and admin dashboard should call them. Endpoint shapes are in Swagger UI
(`/docs`) and `docs/openapi.json`. Error codes are listed in [api.md](api.md).

## Accounts

- **Who can sign up:** people aged 18 or over, by date of birth. Under-18 sign-ups get
  `403 AGE_RESTRICTED` and nothing is stored.
- **Email + password** (`POST /v1/auth/register`): email is lowercased and trimmed. The password
  rule is 8 to 128 characters, not a common password, not the email, and at least 4 distinct
  characters. There are no composition rules, per NIST 800-63B. Passwords are hashed with
  **argon2id** (19 MiB, 2 passes by default).
- **Registration is atomic:** the user, the `terms` and `privacy_notice` consent records and an
  empty profile are written in one MongoDB transaction.
- **Google Sign-In** (`POST /v1/auth/google`): the app gets an ID token from Google and sends it.
  The server verifies it locally against Google's published keys. It checks issuer, audience (one
  of `GOOGLE_OAUTH_CLIENT_IDS`), expiry and `email_verified`.
  - A first-time Google user must also send `dob` and `consents`. Without them the server answers
    `400 VALIDATION_FAILED` listing `body.dob` and `body.consents`, so the client knows to collect
    them.
  - If a password account with that email exists **and is verified**, Google is linked to it.
  - If that account is **unverified**, its password is removed and its sessions are revoked before
    linking. This defends against pre-account hijacking: an attacker registers someone else's email
    first and waits for them to sign in with Google.
- **Email verification:** a 6-digit code is emailed on sign-up. Confirm it with
  `POST /v1/auth/email/verify/confirm`, or request another with `/request` (60 s cooldown).
  Unverified users can use the app; features that need a verified email will check `emailVerified`.

## Tokens and sessions

| Token   | Format                                                  | Lifetime                          | Where the client keeps it                                                    |
| ------- | ------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| Access  | JWT, EdDSA (Ed25519), claims `sub`, `sid`, `role`       | 15 min (`ACCESS_TOKEN_TTL_SEC`)   | Memory                                                                       |
| Refresh | 32 random bytes (base64url); only its SHA-256 is stored | 30 days sliding, 90 days absolute | Android: EncryptedSharedPreferences / Keystore. Web: see "Web clients" below |

- **Sessions:** each sign-in creates a session (one device) in `sessions`.
- **Rotation:** `POST /v1/auth/refresh` returns a new refresh token, and the old one stops working.
  If an **old** token is presented again, the server assumes it was stolen and revokes the whole
  session. Both the thief and the real device must then sign in again.
  - **Client rule:** never run two refreshes in parallel. Queue requests while one refresh is in
    flight, and replace the stored token atomically.
- **Revocation is immediate:** access tokens are short-lived but would otherwise stay valid until
  they expire. So the ids of revoked sessions are kept in Redis for 15 minutes, and `requireAuth`
  rejects their tokens straight away. Sessions are revoked by:
  - logout;
  - logout-all;
  - password reset (all devices);
  - password change (all other devices);
  - token reuse;
  - deleting a device in `GET/DELETE /v1/auth/sessions`.
- **Errors the client must handle:**
  - `TOKEN_EXPIRED`: refresh and retry once.
  - `INVALID_TOKEN` or `INVALID_REFRESH_TOKEN`: sign the user out locally.
- **Key rotation:** add a new key with a new `JWT_KEY_ID`, and move the old public key into
  `JWT_PREVIOUS_PUBLIC_KEYS` for at least 15 minutes so tokens already issued keep working.

### Web clients

The website and admin dashboard (Phases 9 and 10) will get an httpOnly, `SameSite=Strict`
refresh cookie and CSRF protection on the refresh endpoint. Until then the refresh token is
returned in the JSON body, which is what the Android app uses.

## Abuse protection

| Control                        | Limit                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| Registration                   | `AUTH_REGISTER_LIMIT_PER_HOUR` per IP (default 10)                                                  |
| Login, Google, password change | 20 per minute per IP                                                                                |
| Code endpoints (verify, reset) | 10 per 15 minutes per IP; 60 s between codes; 5 guesses per code; codes expire in 15 min            |
| Refresh / logout               | 60 per minute per IP                                                                                |
| Account lockout                | 5 failed logins in 15 minutes locks that email for the rest of the window (`429 TOO_MANY_ATTEMPTS`) |

- Login gives the same `INVALID_CREDENTIALS` response for a wrong password and an unknown email,
  and spends the same argon2 time on both.
- `POST /v1/auth/password/forgot` always returns `202`, whether or not the account exists.
- Registration does reveal that an email is taken (`EMAIL_ALREADY_REGISTERED`). That is a
  deliberate usability trade-off, limited by the per-IP registration limit.
- Emails, IPs and codes are never stored or logged in the clear for these controls:
  - lockout keys are HMACs of the email;
  - sessions and consent records keep an HMAC of the IP;
  - codes are stored as HMACs.

## Roles and permissions

Roles are `user`, `support`, `content_manager`, `analyst`, `admin` and `super_admin`
(`src/modules/users/roles.ts`). Routes check **permissions** with `requirePermission('users:read')`,
never role names. The role is carried in the access token, so a role change applies at the next
refresh, within 15 minutes. Admin routes, their TOTP second factor and role management arrive
in Phase 10.

## Consent (DPDP Act 2023)

- **Ledger:** `consents` is append-only. Each grant or withdrawal is a new row with the purpose,
  the notice version shown, locale, channel and IP HMAC. The current state of a purpose is its
  latest row, from `GET /v1/privacy/consents`.
- **Purposes:**
  - required: `terms`, `privacy_notice`;
  - optional: `health_data_processing`, `ai_processing`, `ai_memory`, `marketing_push`,
    `marketing_email`, `personalized_ads`, `analytics`.
- **Versions:** clients show `GET /v1/legal/{doc}` and send its `version` back. A stale version
  gets `409 NOTICE_VERSION_MISMATCH`. When a notice changes, `needsReconsent: true` tells the
  client to ask again.
- **Withdrawal:**
  - is as easy as granting: `PUT /v1/privacy/consents/{purpose}` with `granted: false`;
  - required purposes can't be withdrawn (`CONSENT_NOT_WITHDRAWABLE`). Account deletion (Phase 8)
    is the way out;
  - modules register withdrawal handlers. Withdrawing `health_data_processing` deletes the stored
    health questionnaire.
- **Legal documents:** the texts in `legal/en/*.md` are **drafts written by engineering** to match
  what the system does. They are served with `status: "draft"` and must be reviewed by counsel
  before launch. Hindi versions are added as `legal/hi/*.md` once reviewed; until then English is
  served, and the response says so (`locale` vs `requestedLocale`).

## Onboarding and profile

- **Steps** (`src/modules/profile/onboarding.steps.ts`):

  | Step        | Contents                                                                 |
  | ----------- | ------------------------------------------------------------------------ |
  | `basics`    | name, sex for calorie equations, optional gender                         |
  | `body`      | height 120–230 cm, weight 30–300 kg                                      |
  | `goal`      | goal and optional target weight                                          |
  | `activity`  | activity level and experience                                            |
  | `workout`   | location, days, session length, equipment                                |
  | `diet`      | diet type, Jain, allergies, restrictions, cuisines, meals, budget, state |
  | `lifestyle` | sleep, stress, water. Optional                                           |

- **Saving:** `GET /v1/onboarding` returns localized titles and a "why we ask" line per step,
  progress, `nextStep` and saved answers. Save each step with `PATCH /v1/onboarding/steps/{step}`,
  in any order and as often as needed. `POST /v1/onboarding/complete` succeeds once every required
  step is saved (`409 ONBOARDING_INCOMPLETE` lists what's missing).
- **Cross-step rules:** for example, a weight-loss target must be below the current weight. These
  are checked against the merged profile, so they apply whichever step is saved last.
- **Editing later:** `PATCH /v1/profile` replaces whole sections with the same validation.
- **Calculations:** calorie and macro targets and risk scoring come in Phase 3 (safety engine and
  targets). They are computed from this profile by deterministic code, not by the AI.

## Health data

- **Questionnaire** (`GET /v1/health-profile/questionnaire`, localized): 7 readiness yes/no
  questions adapted from the PAR-Q+, plus conditions, medication categories, injuries and
  pregnancy status.
- **Consent:** `health_data_processing` must be granted, otherwise `403 CONSENT_REQUIRED`.
- **Encryption at rest:** answers are encrypted with **AES-256-GCM** using a random 256-bit data
  key per user (`user_keys`).
  - The data key is stored wrapped by the master key (`DATA_ENCRYPTION_MASTER_KEY`; a cloud KMS
    replaces it in production).
  - The ciphertext is bound to the user and field (AAD `<userId>:health_profiles.answers`), so it
    can't be copied to another account.
  - The database's validator rejects any health document that has a plaintext `answers` field.
- **Deletion:** deleting a user's key (crypto-shredding, Phase 8) makes their health data
  unreadable everywhere, backups included.
- **Safety assessment (Phase 3):** saving answers runs the safety rules. The assessment
  (constraint tags, matched rules, referrals) is encrypted like the answers; only `riskLevel` and
  `requiresClearance` are in the clear. Details: [fitness-engine.md](fitness-engine.md).

## Email

- Auth emails go into the `email` BullMQ queue, and the worker sends them over SMTP (5 attempts
  with backoff), so a slow mail provider never slows or fails an API request.
- Jobs are deleted once delivered, because they contain codes.
- Templates are plain and accessible, in English and Hindi (`src/modules/email/email.templates.ts`).
- Locally, Mailpit catches every message at http://localhost:8025.

**Production needs a transactional email provider.** It is a paid external service, and choosing
one is still open:

- **Amazon SES (Mumbai):** about $0.10 per 1,000 emails.
- **Resend / Postmark:** free tiers, then about $15–20 per month.

Any provider with an SMTP endpoint works with `SMTP_URL` and no code change. At launch volumes
(sign-up and reset codes) the cost is a few hundred rupees a month at most.
