# API conventions

The machine-readable contract is [`openapi.json`](openapi.json), generated from the Zod schemas (`npm run openapi`). It's also served at `GET /v1/openapi.json` outside production. Clients should generate their types from it.

## Basics

- Base path `/v1`. Breaking changes require a new major version path. Additive changes don't.
- JSON request and response bodies (UTF-8). Request bodies are limited to `BODY_LIMIT` (100 kB by default).
- Every response carries `X-Request-Id`. Send your own (8–128 chars of `A–Z a–z 0–9 . _ : -`) to correlate client and server logs. Otherwise one is generated.
- Localized text is selected with `Accept-Language` (`en` default, `hi` supported).

## Errors

All errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details with content type `application/problem+json`:

```json
{
  "type": "urn:nutrix:problem:validation-failed",
  "title": "Request validation failed",
  "status": 400,
  "code": "VALIDATION_FAILED",
  "detail": "One or more fields are invalid.",
  "instance": "/v1/profile",
  "requestId": "01MAFB2ZDZ7QWXREBGTMR9Q0AQ",
  "errors": [
    {
      "path": "body.weightKg",
      "message": "Too small: expected number to be >=20",
      "code": "too_small"
    }
  ]
}
```

Switch on `code`, never on `title` or `detail`.

| Code                     | Status | When                                                                                     |
| ------------------------ | ------ | ---------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED`      | 400    | Body, query or params failed validation (`errors[]` lists each field as `location.path`) |
| `MALFORMED_JSON`         | 400    | Body isn't valid JSON                                                                    |
| `UNAUTHORIZED`           | 401    | Missing or invalid credentials                                                           |
| `FORBIDDEN`              | 403    | Authenticated but not allowed                                                            |
| `NOT_FOUND`              | 404    | Resource doesn't exist (or isn't yours)                                                  |
| `ROUTE_NOT_FOUND`        | 404    | No such endpoint                                                                         |
| `CONFLICT`               | 409    | State conflict (e.g. duplicate)                                                          |
| `PAYLOAD_TOO_LARGE`      | 413    | Body over the limit                                                                      |
| `UNSUPPORTED_MEDIA_TYPE` | 415    | Unsupported body encoding/charset                                                        |
| `RATE_LIMITED`           | 429    | Too many requests; honour `Retry-After` (seconds)                                        |
| `INTERNAL`               | 500    | Unexpected server error (quote `requestId` to support)                                   |
| `SERVICE_UNAVAILABLE`    | 503    | A dependency is temporarily down; retry with backoff                                     |

## Rate limits

A global per-IP limit (`RATE_LIMIT_GLOBAL_PER_MIN`, default 300/min). Responses include `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`. A `429` includes `Retry-After`. Stricter per-route limits (login, AI) arrive with those features. `/healthz` and `/readyz` are not limited.

## Current endpoints

| Method | Path               | Auth | Purpose                                                                                                                                        |
| ------ | ------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/healthz`         | none | Liveness: process is up                                                                                                                        |
| GET    | `/readyz`          | none | Readiness: `mongo` and `redis` required, `worker` heartbeat informational. 503 when not ready                                                  |
| GET    | `/v1/config/app`   | none | `android.minVersion` (force update below), `android.latestVersion` (optional update), `maintenance.enabled` + localized `message`. Cached 30 s |
| GET    | `/v1/openapi.json` | none | OpenAPI 3.1 document (disabled in production unless `OPENAPI_ENABLED=true`)                                                                    |

`/v1/config/app` values live in the `system_config` collection (keys `app.android.minVersion`, `app.android.latestVersion`, `app.maintenance`). They'll be editable from the admin dashboard in Phase 10. Until then, update them in MongoDB. Invalid values are ignored in favour of safe defaults.

The planned endpoint list for later phases is in the NutriX plan (`docs/plan/04-api-design.md`).
