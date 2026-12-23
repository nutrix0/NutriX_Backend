# Deploy and rollback

One image runs the API (`node dist/server.js`), the worker (`node dist/worker.js`) and migrations
(`node node_modules/migrate-mongo/bin/migrate-mongo.js up -f migrate-mongo-config.js`).
Tag images with the git SHA; never deploy `latest`.

## Deploy

1. CI green on the commit (lint, typecheck, tests, OpenAPI up to date, audit, image build + Trivy).
2. Read the migrations in the release. Migrations must be **backwards compatible** with the
   running version (add fields/indexes; never rename or drop in the same release that stops using
   them). Index builds on large collections: create them in a separate release first.
3. Run migrations once (a one-off job with the new image). Check `migrate:status`.
4. Roll the API instances one at a time (rolling update): each new instance must pass `/readyz`
   before the next old one stops. SIGTERM drains: the server stops accepting connections, finishes
   in-flight requests, closes queues, Redis and Mongo, then exits (hard stop after
   `SHUTDOWN_TIMEOUT_MS`, default 10 s). Give the platform a stop grace period ≥ 15 s.
5. Roll the worker (one instance is enough; BullMQ jobs that were running are retried).
6. Watch for 15 minutes: 5xx rate, p95 latency, `/readyz`, queue lag, error logs.
7. Clients: the apps read `GET /v1/config/app` for minimum versions and the maintenance banner.

## Roll back

- **Code only**: redeploy the previous image tag (API, then worker). Safe because migrations are
  backwards compatible.
- **A migration broke something**: prefer a forward fix. `migrate-mongo down` exists for each
  migration, but several refuse to run when user data exists (by design). Restore from backup
  only for data corruption ([backup-restore.md](backup-restore.md)).
- **Config/feature flag**: Admin → Settings → History → roll back (audited, needs step-up).
- **Secrets**: re-apply the previous value from the secret store's version history.

## Release hygiene

- Only CI-built images from `main`.
- Note user-visible changes and migrations in the release notes.
- Mobile releases are independent: the API must keep serving the last two app versions.
