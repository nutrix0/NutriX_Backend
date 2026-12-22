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
2. Roll the API replicas (rolling restart, gated on `/readyz`).
3. Roll the worker(s).

Shutdown is graceful on `SIGTERM`: the HTTP server stops accepting connections and finishes in-flight requests, workers finish active jobs, then the Redis and MongoDB connections close. `SHUTDOWN_TIMEOUT_MS` (default 10 s) forces exit. Give the orchestrator a stop grace period longer than that.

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

Infrastructure provisioning, monitoring and backups are covered in Phase 11 of the roadmap.
