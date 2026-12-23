# Backend architecture

The full platform architecture (mobile, web, admin, AI) is in the NutriX plan (`docs/plan/02-system-architecture.md` in the main repo). This page covers how the backend code is organised.

## Process roles

One codebase and one Docker image, two process types:

| Process | Entrypoint      | Responsibilities                                                                   | Scales by                                |
| ------- | --------------- | ---------------------------------------------------------------------------------- | ---------------------------------------- |
| API     | `src/server.ts` | HTTP requests, SSE streams (later), webhooks (later)                               | Request load (stateless; run N replicas) |
| Worker  | `src/worker.ts` | BullMQ jobs: AI generation, billing events, notifications, exports, scheduled jobs | Queue depth                              |

Both connect to MongoDB and Redis. Migrations run as a one-off command (`npm run migrate:up`, or the `migrate` compose service) **before** new API/worker versions start.

## Request lifecycle (`src/app.ts`)

Order matters. Each step can end the request with a problem+json error.

1. **`httpLogger`**: assigns `req.id` (from a safe `X-Request-Id` or a new ULID), echoes it as `X-Request-Id`, logs one line per request (method, URL, status, time; never bodies).
2. **`securityHeaders`**: helmet with a deny-all CSP. Only Swagger UI at `/docs` (non-production) gets a relaxed, self-only policy.
3. **`corsPolicy`**: CORS headers only for allowlisted origins.
4. **Health router**: `/healthz`, `/readyz`. These come before rate limiting so load balancers are never throttled.
5. **Rate limiter**: per client IP, Redis-backed in production (`TRUST_PROXY` must be correct behind proxies).
6. **`express.json`**: size-limited, strict JSON. Parse errors become `MALFORMED_JSON` / `PAYLOAD_TOO_LARGE`.
7. **`/v1` routers**: module routes.
8. **`notFoundHandler`**: `ROUTE_NOT_FOUND`.
9. **`errorHandler`**: converts anything thrown into problem+json. `AppError`s are expected (client errors); anything else becomes a 500 with no internal details, logged at error level with the request ID.

Express 5 forwards rejected promises from async handlers to the error handler, so handlers just `throw`.

## Module pattern

Each domain lives in `src/modules/<domain>/` and grows into these files as needed:

```
<domain>.routes.ts      Express router + OpenAPI registration (registerXOpenApi)
<domain>.controller.ts  HTTP ↔ service mapping (validateRequest, status codes), optional for tiny modules
<domain>.service.ts     business logic; the only thing other modules may call
<domain>.repository.ts  queries; enforces ownership (userId filter) for user data
<domain>.model.ts       Mongoose schema + indexes (indexes mirrored by a migration)
<domain>.jobs.ts        BullMQ processors for this domain
```

Rules:

- Modules call each other **only through services**, never another module's model or repository.
- Dependencies are passed in (constructor/factory arguments), not imported singletons, so tests can substitute them. `src/container.ts` is the composition root: `buildServices(env, logger, adapters)` wires every service. The adapters (revocation list, login throttle, email outbox, Google verifier) are the parts that touch Redis, queues or the network, and tests pass in-memory versions.
- Authenticated routes use `requireAuth` (sets `req.auth`), then `requirePermission(...)` where needed. Handlers read the user with `authOf(req)`.
- Input is validated at the edge with Zod (`validateRequest`). Services receive typed, trusted values.
- Every user-scoped query filters by the authenticated `userId` in the repository layer (Phase 2 onwards).
- Indexes are declared on the model **and** created by a migration with the same name. `autoIndex` is off in production.
- New routes register their OpenAPI path in the module's `register*OpenApi` function, which is called from `buildApiRegistry()` in `src/routes.ts`.

## Fitness engine

`src/engine/` holds pure calculation and safety code: no database, HTTP, clock or randomness (ESLint rejects such imports and calls there). Modules pass data in and store what comes out. See [fitness-engine.md](fitness-engine.md) and [ADR 0005](adr/0005-deterministic-engine-and-targets.md).

Modules react to each other's changes through small hooks wired in `src/container.ts`: `profiles.onChange` and `health.onChange` recompute targets, and the `health_data_processing` withdrawal hook deletes health data and health-influenced targets.

## Workouts

`src/engine/workout/` holds the pure plan builder, validator, progression and session maths; `src/modules/workouts/` wires them to MongoDB and HTTP. The published exercise library is cached in memory for 60 s per process. Plans are validated on every read against the live profile. See [workouts.md](workouts.md) and [ADR 0006](adr/0006-deterministic-workout-plans-and-offline-sync.md).

## Nutrition

`src/engine/nutrition/` holds the pure eligibility rules, recipe maths, meal planner, validator, swaps, shopping list and day totals; `src/modules/nutrition/` wires them to MongoDB and HTTP. The published food and recipe library is cached in memory for 60 s per process. `DietContextService` combines the onboarding diet answers, screening tags and current targets. Onboarding completion builds the first weekly plan through a `profiles.onChange` hook. See [nutrition.md](nutrition.md) and [ADR 0007](adr/0007-deterministic-meal-plans-and-food-logging.md).

## Errors

`AppError(status, code, { detail, errors, headers })` and the `errors.*` helpers in `src/core/http/errors.ts`. Codes are part of the public API contract (see [api.md](api.md)).

## Configuration and secrets

`loadEnv()` validates `process.env` with Zod at startup and exits on invalid config. Secrets come only from the environment (`.env` locally, a secret manager in production). The logger redacts known sensitive fields.

## Queues

Queue names are declared in `src/core/queue/queues.ts` (`QueueName`). Keys are namespaced under `${REDIS_KEY_PREFIX}:bull`. Default job options: 3 attempts with exponential backoff, completed jobs kept 24 h, failed jobs 7 days. Each process uses its own Redis connection, and worker connections use `maxRetriesPerRequest: null` as BullMQ requires.

Queues today: `system` (housekeeping) and `email` (transactional email, 5 attempts, deleted on delivery because jobs contain codes). The API enqueues through `EmailOutbox`, and the worker sends with `SmtpEmailSender`.

Currently scheduled: `system` / `heartbeat` every 30 s, which writes `${prefix}:worker:heartbeat` (TTL 90 s). `/readyz` reports it as an informational check.

## Testing strategy

| Layer    | Tooling                                                | Example                                                                             |
| -------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Unit     | Vitest                                                 | env parsing, problem mapping, readiness, validation, logger redaction               |
| Property | fast-check                                             | engine safety limits over random profiles, safety rule invariants, EMA bounds       |
| HTTP     | Supertest against `createApp()` with injected fakes    | error format, CORS, rate limit, config endpoint                                     |
| Database | `mongodb-memory-server` (real `mongod`)                | migrations up/down, model + endpoint                                                |
| Database | `MongoMemoryReplSet` (transactions)                    | full auth/consent/onboarding/health flows over HTTP, model ↔ migration index parity |
| Redis    | real Redis via `TEST_REDIS_URL` (CI service container) | shared rate limits, revocation list, login lockout, BullMQ round trip               |
| SMTP     | Mailpit via `TEST_SMTP_URL` (CI service container)     | rendered email actually delivered                                                   |

Tests never use the database configured in `.env`.
