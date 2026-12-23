# Deployment

## Image

`Dockerfile` builds one image (Node 22 Alpine, runs as the non-root `node` user under `tini`):

| Role          | Command                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| API (default) | `node dist/server.js` (healthcheck: `GET /healthz`)                                  |
| Worker        | `node dist/worker.js`                                                                |
| Migrations    | `node node_modules/migrate-mongo/bin/migrate-mongo.js up -f migrate-mongo-config.js` |

```bash
docker build -t nutrix-backend:<git-sha> .
```

Set `APP_VERSION=<git-sha or semver>` at runtime so logs and `/healthz` identify the release.

## Release order

1. Run migrations as a one-off job with the new image. Migrations must be backwards compatible with the version still running (expand, then contract).
   After migrations, import content when it changed: `npm run content:exercises` and `npm run content:nutrition` (both idempotent). Until foods are imported, meal plan endpoints answer `503 NUTRITION_LIBRARY_UNAVAILABLE`.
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

## Production checklist (current scope)

- [ ] Dedicated MongoDB user per environment with `readWrite` on its database only (never `atlasAdmin`), password stored in the secret manager, Atlas IP access list restricted to the app hosts (not `0.0.0.0/0`).
- [ ] `REDIS_URL` uses TLS and a password.
- [ ] `TRUST_PROXY` matches the real proxy chain (otherwise rate limits key on the proxy IP).
- [ ] `CORS_ORIGINS` lists only the production website and admin origins.
- [ ] Load balancer health check → `/readyz`; container liveness → `/healthz`.
- [ ] Logs shipped as JSON from stdout; alerts on `level >= error`.
- [ ] Migrations applied (`migrate:status` shows nothing pending).
- [ ] `JWT_PRIVATE_KEY` and `DATA_ENCRYPTION_MASTER_KEY` generated per environment, stored in the secret manager, never shared between environments. The master key is backed up: losing it makes encrypted health data unrecoverable.
- [ ] `SMTP_URL` points to the chosen transactional email provider, with SPF, DKIM and DMARC set up for the `EMAIL_FROM` domain.
- [ ] `GOOGLE_OAUTH_CLIENT_IDS` holds the production Android and web OAuth client IDs (Google Cloud console, free).
- [ ] [Safety rules and limits](safety-rules.md) signed off by a physician and a registered dietitian (movement tags by a physiotherapist or trainer).
- [ ] Legal documents reviewed by counsel, `-draft` removed from their versions in `src/modules/legal/legal-documents.ts`, and a Grievance Officer named in the privacy notice.

Infrastructure provisioning, monitoring and backups are covered in Phase 11 of the roadmap.
