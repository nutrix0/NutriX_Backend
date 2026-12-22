# NutriX Backend

API and background worker for **NutriX**, an AI-powered fitness and nutrition platform for India.
Node.js 22 · Express 5 · TypeScript · MongoDB (Mongoose 9) · Redis (BullMQ, rate limits) · Zod.

> **Status: Phase 1 (project foundation) complete.** Auth and onboarding (Phase 2) come next.
> The product plan, database design, full endpoint list and roadmap live in the main repo under
> `docs/plan/` (NutriX). This README covers working on the backend.

## What's in Phase 1

| Area          | What exists                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| HTTP          | Express 5 app factory, security headers (helmet), CORS allowlist, JSON body limit, request IDs, structured access logs           |
| Errors        | RFC 9457 `application/problem+json` everywhere, with stable `code`s ([docs/api.md](docs/api.md))                                 |
| Validation    | Zod: environment at boot (fails fast), request parts via `validateRequest()`                                                     |
| Rate limiting | Global per-IP limit backed by Redis (shared across replicas); probes are exempt                                                  |
| Data          | Mongoose connection management, `migrate-mongo` migrations, baseline `system_config` collection                                  |
| Jobs          | BullMQ worker process with a heartbeat job; `/readyz` reports worker liveness                                                    |
| Endpoints     | `GET /healthz`, `GET /readyz`, `GET /v1/config/app` (force-update + maintenance banner, en/hi), `GET /v1/openapi.json`           |
| Ops           | Graceful shutdown, multi-stage Docker image (non-root, tini, healthcheck), Docker Compose dev stack                              |
| Quality       | 60 tests (unit + HTTP + real MongoDB + real Redis), ESLint strict type-checked, Prettier, GitHub Actions CI with secret scanning |

## Quick start

Requirements: Node.js ≥ 22.12, npm, and Docker (for Redis or the full local stack).

```bash
npm ci
cp .env.example .env        # then fill in MONGODB_URI (Atlas or local)
docker compose up -d redis  # Redis on localhost:6379
npm run migrate:up          # apply database migrations
npm run dev                 # API on http://localhost:4000 (auto-reload)
npm run dev:worker          # background worker, in a second terminal
```

Check it's working:

```bash
curl localhost:4000/readyz            # mongo, redis, worker status
curl localhost:4000/v1/config/app
open http://localhost:4000/v1/openapi.json
```

### Fully local stack (no Atlas)

```bash
docker compose up --build   # mongo (replica set) + redis + migrations + api + worker
```

The compose stack uses its own local MongoDB and ignores `.env`.

## Scripts

| Script                                                                             | Purpose                                                      |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `npm run dev` / `dev:worker`                                                       | Run API / worker from source with reload (loads `.env`)      |
| `npm run build` · `start` · `start:worker`                                         | Compile to `dist/` and run the compiled output               |
| `npm test`                                                                         | All tests. Redis tests run only when `TEST_REDIS_URL` is set |
| `npm run test:coverage`                                                            | Tests with coverage report (`coverage/`)                     |
| `npm run lint` · `typecheck` · `format` · `format:check`                           | Static checks                                                |
| `npm run migrate:up` · `migrate:down` · `migrate:status` · `migrate:create <name>` | Database migrations                                          |
| `npm run openapi`                                                                  | Regenerate `docs/openapi.json` (CI fails if it's stale)      |

To run the Redis integration tests locally:

```bash
docker compose up -d redis
TEST_REDIS_URL=redis://localhost:6379 npm test
```

The first test run downloads a MongoDB binary for `mongodb-memory-server` (about 100 MB, cached).
Tests never touch the database in your `.env`.

## Configuration

All variables are validated at startup by [`src/config/env.ts`](src/config/env.ts), and the process exits with a readable report (it never prints values) if something is wrong. See [`.env.example`](.env.example) for the full list with comments. The essentials:

| Variable          | Required | Notes                                                                             |
| ----------------- | -------- | --------------------------------------------------------------------------------- |
| `MONGODB_URI`     | yes      | `mongodb+srv://…` (Atlas) or `mongodb://…`                                        |
| `MONGODB_DB_NAME` | no       | Default `NutriX`                                                                  |
| `REDIS_URL`       | yes      | `redis://` or `rediss://` (TLS)                                                   |
| `CORS_ORIGINS`    | no       | Comma-separated browser origins (website, admin)                                  |
| `TRUST_PROXY`     | prod     | Number of proxy hops in front of the API, so client IPs (rate limits) are correct |
| `NODE_ENV`        | prod     | `production` disables OpenAPI by default and implicit index creation              |

## Project layout

```
src/
  server.ts            API entrypoint: connect, listen, graceful shutdown
  worker.ts            Worker entrypoint: BullMQ queues and processors
  app.ts               createApp(deps): middleware order, no I/O (used by tests)
  routes.ts            /v1 router and OpenAPI registry
  config/env.ts        validated configuration
  core/                cross-cutting building blocks
    http/              AppError + codes, problem+json, validateRequest, locale (en/hi)
    middleware/        request logging/IDs, errors, rate limit, security headers/CORS
    db/ redis/ queue/  connections and factories
    openapi/           registry + generator
    lifecycle/         graceful shutdown
  modules/<domain>/    one folder per domain (system now; auth, profile, workouts... next)
migrations/            migrate-mongo scripts (indexes, seed data)
test/unit|integration  Vitest + Supertest; real MongoDB (in-memory) and Redis
docs/                  architecture, API conventions, deployment, ADRs, openapi.json
```

How a module is structured, and the rules between modules, are in [docs/architecture.md](docs/architecture.md).

## Documentation

- [docs/architecture.md](docs/architecture.md): request lifecycle, module pattern, process roles
- [docs/api.md](docs/api.md): API conventions (errors, validation, rate limits, localization) and current endpoints
- [docs/deployment.md](docs/deployment.md): Docker image, environments, migrations, production checklist
- [docs/adr/](docs/adr/): architecture decision records

## Security notes

- Never commit `.env`. It's gitignored, and CI runs gitleaks on every push.
- Logs redact credentials and personal data (`src/core/logger.ts`). Add new sensitive field names there.
- Use a dedicated MongoDB user per environment with `readWrite` on its own database only, not an Atlas admin user.
