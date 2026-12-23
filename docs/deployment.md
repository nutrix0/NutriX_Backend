# Deployment

## Image

`Dockerfile` builds one image (Node 22 Alpine, runs as the non-root `node` user under `tini`):

| Role          | Command                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| API (default) | `node dist/server.js` (healthcheck: `GET /healthz`)                                  |
| Worker        | `node dist/worker.js` (email, heartbeat, `ai` plan generation and `progress` jobs)   |
| Migrations    | `node node_modules/migrate-mongo/bin/migrate-mongo.js up -f migrate-mongo-config.js` |
| Content       | `node dist/cli/import-content.js` (exercises, foods, recipes, badges; idempotent)    |

The image is ~390 MB (Node runtime ~125 MB, production `node_modules` ~115 MB). It contains no
npm/npx/yarn, no dev dependencies, no `.env`, tests or docs; application files are owned by root
and the process runs as `node` (uid 1000). CI builds it and fails on fixable HIGH/CRITICAL
vulnerabilities (Trivy) and Dockerfile misconfigurations.

```bash
docker build -t nutrix-backend:<git-sha> .
```

Set `APP_VERSION=<git-sha or semver>` at runtime so logs and `/healthz` identify the release.

## Release order

1. Run migrations as a one-off job with the new image. Migrations must be backwards compatible with the version still running (expand, then contract).
   After migrations, import content when it changed: `node dist/cli/import-content.js` in the image (or `npm run content:exercises`, `content:nutrition`, `content:achievements` from a checkout); all idempotent. Until foods are imported, meal plan endpoints answer `503 NUTRITION_LIBRARY_UNAVAILABLE`.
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

## Production platform (provider-agnostic)

Any container platform works (a managed container service, Kubernetes, or VMs with a process
manager). Nothing here is provisioned; choose providers before launch.

```
Users ─▶ Cloudflare (DNS, TLS, WAF, rate limiting, caching of /v1/public/*)
          ─▶ platform load balancer ─▶ API containers (≥ 2, stateless, autoscaled on CPU)
                                       Worker container (1; 2 for availability; schedulers dedupe)
                                       Migration/content job (one-off per release)
          API + worker ─▶ MongoDB Atlas (ap-south-1)   ─▶ continuous backup + PITR
                        ─▶ Managed Redis (TLS)          ─▶ rate limits, revocations, queues
                        ─▶ SMTP provider, Razorpay, Google Play, Expo push, (Claude API if enabled)
```

### Containers

- **API**: ≥ 2 replicas in different zones. One Node process uses one core: size by CPU, roughly
  1 vCPU / 512 MB per replica, and scale out (see [performance.md](performance.md) for measured
  throughput per replica). Liveness `GET /healthz`, readiness `GET /readyz`. Stop grace period
  ≥ 15 s (graceful shutdown uses up to `SHUTDOWN_TIMEOUT_MS`, default 10 s).
- **Worker**: same image, `node dist/worker.js`, 0.5–1 vCPU / 512 MB. No inbound traffic.
- **Read-only root filesystem** is supported (the app writes nothing to disk); mount `/tmp` as
  tmpfs if the platform requires a writable path.

### Configuration and secrets

- Non-secret settings as plain environment variables (see `.env.example` for the full list).
- Secrets only through the platform's secret store, injected as environment variables at start:
  `MONGODB_URI`, `REDIS_URL`, `JWT_PRIVATE_KEY`, `JWT_PREVIOUS_PUBLIC_KEYS`,
  `DATA_ENCRYPTION_MASTER_KEY`, `SMTP_URL`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`,
  `PLAY_SERVICE_ACCOUNT_JSON`, `ADMOB_SSV_*` if used, `WEB_REVALIDATE_SECRET`, `EXPO_ACCESS_TOKEN`,
  `ANTHROPIC_API_KEY` (only if AI is enabled). Inventory and rotation: [security.md](security.md)
  and [runbooks/key-rotation.md](runbooks/key-rotation.md).
- With `NODE_ENV=production` the API refuses to start on unsafe settings and lists every problem:
  non-https or localhost CORS origins and site URLs, `TRUST_PROXY` not set explicitly, a `.local`
  sender, pretty logs, Razorpay without a webhook secret, Play without RTDN audience, the default
  development encryption key id, and missing secrets.
- `RAZORPAY_API_BASE_URL` is for isolated test stacks only; never set it in production.

### MongoDB Atlas

- **Tier**: M10 or larger (dedicated; M0/M2/M5 shared tiers have no PITR, limited connections and
  throttled throughput). Start at M10/M20 and watch CPU, connections and the slow-query profiler.
- **Region**: AWS `ap-south-1` (Mumbai), a 3-node replica set across availability zones. Data
  stays in India (CERT-In log location, DPDP expectations; **needs counsel** for any transfer).
- **Backups**: Cloud Backup with **continuous backup (point-in-time restore)**; snapshot policy at
  least daily, retained ≥ 7 days daily / 4 weeks weekly / 12 months monthly, and a copy to a
  second region if the plan allows. Restore drills: [runbooks/backup-restore.md](runbooks/backup-restore.md).
- **Access**: one database user per environment with `readWrite` on its own database; network
  access limited to the platform's egress IPs or private endpoint / VPC peering; TLS is always on.
- **Connections**: each API replica opens up to `MONGODB_MAX_POOL_SIZE` (default 20) connections;
  replicas × pool must stay within the tier's connection limit.
- Driver defaults keep `retryWrites` and `retryReads` on (they survive a primary election).

### Redis

A managed Redis with TLS (`rediss://`) and a password, in the same region (Mumbai): e.g.
AWS ElastiCache/MemoryDB, Upstash, Redis Cloud or Aiven. 250 MB is plenty at launch. Use a
provider with persistence (AOF or snapshots) so queued jobs survive a restart; `maxmemory-policy`
must be `noeviction` (BullMQ requirement). What happens when it's lost:
[runbooks/playbooks.md](runbooks/playbooks.md#redis-lost).

### Cloudflare in front

- Proxied DNS for `api.` (and the website/admin), TLS mode **Full (strict)**, minimum TLS 1.2,
  HSTS already sent by the API.
- **Lock the origin**: accept traffic only from Cloudflare (Cloudflare IP allowlist on the load
  balancer, or Authenticated Origin Pulls / a tunnel). Otherwise clients can bypass the WAF and
  spoof `X-Forwarded-For`.
- `TRUST_PROXY` = number of proxies in front of the API: Cloudflare + platform load balancer = 2.
  Too low and every user shares the proxy's IP (rate limits hit everyone); too high and clients
  can choose their own IP. Verify after deploy: two requests from different networks must show
  independent `RateLimit-Remaining` counters.
- WAF managed rules on; a rate-limiting rule as a backstop for `/v1/auth/*` (e.g. 20/min/IP) and
  for the whole API (e.g. 600/min/IP).
- Cache rules: `/v1/public/*` may be cached at the edge for 5–15 minutes (public content, no
  cookies, no `Authorization`); bypass cache for everything else. Webhooks must not be challenged
  (skip bot fight / WAF challenges for `/v1/webhooks/*`; their signatures are verified).

### Logging, monitoring and alerts

- Logs are JSON on stdout (pino, PII redacted). Ship them to a log store **in India with ≥ 180 days
  retention** (CERT-In; see [runbooks/breach-notification.md](runbooks/breach-notification.md)).
- Uptime checks on `https://api.<domain>/readyz` from two regions, every minute.
- Error reporting: the `ErrorReporter` hook (Sentry-compatible) can be wired to any provider.

| Alert                  | Condition (suggested starting point)                                | Severity |
| ---------------------- | ------------------------------------------------------------------- | -------- |
| API 5xx rate           | > 1% of requests for 5 min (> 5% → page)                            | 2 / 1    |
| API latency            | p95 > 800 ms for 10 min                                             | 3 → 2    |
| Readiness              | `/readyz` failing on any instance for 3 min; all instances → page   | 2 / 1    |
| Worker heartbeat       | `/readyz` shows `worker: down` for 5 min                            | 2        |
| Queue lag              | waiting jobs in `email` or `ai` > 500, or oldest waiting > 10 min   | 2        |
| Failed jobs            | > 20 failed jobs/hour in any queue                                  | 3        |
| AI budget              | spend > 80% of `ai.dailyBudgetUsd` (logged `ai budget`)             | 3        |
| Payment webhooks       | any 4xx/5xx answers to `/v1/webhooks/razorpay` or `play-rtdn`       | 2        |
| Reconcile              | `billing reconcile run` log missing for > 7 h                       | 3        |
| Auth anomalies         | 401/429 rate on `/v1/auth/login` > 10× baseline                     | 2        |
| MongoDB (Atlas alerts) | CPU > 80%, connections > 80% of limit, replication lag > 10 s, disk | 2        |
| Redis                  | memory > 80%, evictions > 0, connection errors                      | 2        |
| Backups                | Atlas backup failed / PITR window shorter than configured           | 2        |

### Status page

A hosted status page on a separate domain/provider from the API (so it stays up when the API
doesn't), fed by the uptime checks above; components: App API, Website, Payments, Notifications,
AI coach. Link it from the app's help screen and the website footer. Incident updates come from
the comms role in [runbooks/incident-response.md](runbooks/incident-response.md).

### Test stack (no external services)

`scripts/test-stack.sh up` starts an isolated production-mode stack in Docker: a 3-node MongoDB
replica set, Redis, Mailpit, migrations, N API replicas behind nginx on `http://127.0.0.1:4100`
(`STACK_API_REPLICAS`) and a worker, with throwaway keys and fake Razorpay credentials pointing
nowhere. It's what load, chaos and security scans run against. `scripts/test-stack.sh down`
removes everything, volumes included.
