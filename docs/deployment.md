# Deployment

## Image

`Dockerfile` builds one image (Node 22 Alpine, runs as the non-root `node` user under `tini`):

| Role          | Command                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| API (default) | `node dist/server.js` (healthcheck: `GET /healthz`)                                  |
| Worker        | `node dist/worker.js` (email, heartbeat, `ai` plan generation and `progress` jobs)   |
| Migrations    | `node node_modules/migrate-mongo/bin/migrate-mongo.js up -f migrate-mongo-config.js` |

```bash
docker build -t nutrix-backend:<git-sha> .
```

Set `APP_VERSION=<git-sha or semver>` at runtime so logs and `/healthz` identify the release.

## Release order

1. Run migrations as a one-off job with the new image. Migrations must be backwards compatible with the version still running (expand, then contract).
   After migrations, import content when it changed: `npm run content:exercises`, `npm run content:nutrition` and `npm run content:achievements` (all idempotent). Until foods are imported, meal plan endpoints answer `503 NUTRITION_LIBRARY_UNAVAILABLE`.
2. Roll the API replicas (rolling restart, gated on `/readyz`).
3. Roll the worker(s).

Shutdown is graceful on `SIGTERM`: the HTTP server stops accepting connections and finishes in-flight requests, workers finish active jobs (including email sends), then queue, Redis and MongoDB connections close. `SHUTDOWN_TIMEOUT_MS` (default 10 s) forces exit. Give the orchestrator a stop grace period longer than that.

## Environments

|               | Local                        | Staging                     | Production                                           |
| ------------- | ---------------------------- | --------------------------- | ---------------------------------------------------- |
| MongoDB       | Compose or Atlas dev cluster | Separate Atlas project      | Atlas M10+ in `ap-south-1`, continuous backup + PITR |
| Redis         | Compose                      | Managed (small)             | Managed (ElastiCache / Upstash), TLS (`rediss://`)   |
| `NODE_ENV`    | development                  | production                  | production                                           |
| OpenAPI       | on                           | on (`OPENAPI_ENABLED=true`) | off                                                  |
| `TRUST_PROXY` | 0                            | proxy hops                  | proxy hops (e.g. Cloudflare + Caddy = 2)             |

## AI configuration

AI is off unless `ANTHROPIC_API_KEY` is set (API **and** worker). Paid service: Claude API, billed
per token by Anthropic; see [ai.md](ai.md#cost-controls) for expected costs.

| Variable              | Default             | Meaning                                                    |
| --------------------- | ------------------- | ---------------------------------------------------------- |
| `ANTHROPIC_API_KEY`   | (unset)             | Unset or empty = AI disabled, standard plans only          |
| `AI_MODEL_DEFAULT`    | `claude-haiku-5-5`  | Initial and repair attempts                                |
| `AI_MODEL_ESCALATION` | `claude-sonnet-5-5` | Final attempt, with server-side refusal fallback           |
| `AI_DAILY_BUDGET_USD` | `5`                 | Spend breaker per UTC day across all users (0 = AI paused) |
| `AI_TIMEOUT_MS`       | `60000`             | Per request                                                |
| `AI_MAX_RETRIES`      | `2`                 | SDK retries on connection errors, 429 and 5xx              |

Set a monthly spend limit in the Claude Console as a second guard. The key goes in the secret
manager, never in git or logs.

## Background jobs

The worker registers its schedules on start (BullMQ job schedulers, so several worker replicas
don't duplicate them):

| Queue      | Job              | Schedule       | What it does                                                                                   |
| ---------- | ---------------- | -------------- | ---------------------------------------------------------------------------------------------- |
| `system`   | `heartbeat`      | every 30 s     | Worker heartbeat for `/readyz`                                                                 |
| `progress` | `reminders`      | `*/15 * * * *` | Workout/meal/water reminders at users' local times (quiet hours, de-dup), then deferred pushes |
| `progress` | `weekly-reports` | `5 * * * *`    | Weekly report for users whose local time passed Monday 06:00; inbox item and opted-in push     |

Jobs are idempotent (unique `weekly_reports` per user/week, notification de-dup keys), so a
retried or overlapping run is harmless.

## Push notifications

Push goes through the **Expo Push API** (`https://exp.host/--/api/v2/push/send`), which is free.
The app registers `ExponentPushToken[…]` tokens from `expo-notifications`; Android delivery uses
the FCM credentials uploaded to the Expo project (EAS), so the backend needs no Firebase key.

| Variable            | Default | Meaning                                                                            |
| ------------------- | ------- | ---------------------------------------------------------------------------------- |
| `PUSH_ENABLED`      | `true`  | `false` keeps notifications in the inbox only (nothing is sent)                    |
| `EXPO_ACCESS_TOKEN` | (unset) | Only when "enhanced push security" is on for the Expo project; secret manager only |

Only the worker sends pushes in normal operation (reminders, weekly reports, deferred pushes);
the API sends one when a badge is earned during a sync. Tests always use a fake sender.

## Production checklist (current scope)

- [ ] Dedicated MongoDB user per environment with `readWrite` on its database only (never `atlasAdmin`), password stored in the secret manager, Atlas IP access list restricted to the app hosts (not `0.0.0.0/0`).
- [ ] `REDIS_URL` uses TLS and a password.
- [ ] `TRUST_PROXY` matches the real proxy chain (otherwise rate limits key on the proxy IP).
- [ ] `CORS_ORIGINS` lists only the production website and admin origins.
- [ ] Load balancer health check → `/readyz`; container liveness → `/healthz`.
- [ ] Logs shipped as JSON from stdout; alerts on `level >= error`.
- [ ] If AI is enabled: key in the secret manager, Console spend limit set, `AI_DAILY_BUDGET_USD` chosen, live evals run and the baseline recorded.
- [ ] Migrations applied (`migrate:status` shows nothing pending) and content imported (exercises, nutrition, achievements).
- [ ] Expo project has FCM credentials for Android push; `EXPO_ACCESS_TOKEN` set if enhanced push security is on.
- [ ] `JWT_PRIVATE_KEY` and `DATA_ENCRYPTION_MASTER_KEY` generated per environment, stored in the secret manager, never shared between environments. The master key is backed up: losing it makes encrypted health data unrecoverable.
- [ ] `SMTP_URL` points to the chosen transactional email provider, with SPF, DKIM and DMARC set up for the `EMAIL_FROM` domain.
- [ ] `GOOGLE_OAUTH_CLIENT_IDS` holds the production Android and web OAuth client IDs (Google Cloud console, free).
- [ ] [Safety rules and limits](safety-rules.md) signed off by a physician and a registered dietitian (movement tags by a physiotherapist or trainer).
- [ ] Legal documents reviewed by counsel, `-draft` removed from their versions in `src/modules/legal/legal-documents.ts`, and a Grievance Officer named in the privacy notice.

Infrastructure provisioning, monitoring and backups are covered in Phase 11 of the roadmap.
