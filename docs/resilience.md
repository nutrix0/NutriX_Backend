# Resilience: dependency failures

Measured on the isolated test stack (`scripts/test-stack.sh`), never against Atlas or external
services. `load/chaos.js` calls the core endpoints once a second while a dependency is stopped;
the mixed load profile was used for the failover test. Operating procedures:
[runbooks/playbooks.md](runbooks/playbooks.md).

## Summary

| Failure                           | Must keep working                       | Result                                                                                                                              |
| --------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Redis down 35 s                   | Signed-in use, syncs, public pages      | **Fixed.** Before: requests hung up to 26.6 s, public pages 500. After: all 200 in < 100 ms; sign-in 503 (by design); `/readyz` 503 |
| MongoDB primary `rs.stepDown()`   | Everything, no lost or duplicated syncs | 0 failed of 4,204 requests, max 437 ms; no duplicate entries/sessions                                                               |
| SMTP (Mailpit) down               | Everything except mail delivery         | `password/forgot` 202 in 18 ms; job failed, retried and delivered after recovery                                                    |
| Razorpay API unreachable          | Everything except checkout              | Checkout 502 `PAYMENT_PROVIDER_ERROR` ("nothing was charged"), no pending subscription stored                                       |
| AI provider errors, 529, timeouts | Plans and chat fall back                | Automated tests (below): standard plan fallback, 503 `AI_UNAVAILABLE`, budget breaker                                               |
| API process SIGTERM under load    | No failed requests                      | Stopped in 322 ms, exit 0, 0 failed of 1,480 requests (nginx retried on the other replica)                                          |

## Redis

Redis backs rate-limit counters, the access-token revocation list, the login lockout, the
entitlement cache, AI quota/budget counters, the worker heartbeat and BullMQ queues.

**Before**: ioredis queues commands while disconnected and fails them only after three reconnect
attempts with backoff up to 5 s, so every request waited (dashboard 26.6 s, held until Redis came
back) and a rate-limit store error became a 500.

**Policy now** (decided per function, logged at most every 10 s per component):

| Function                                                         | During an outage                                                                  | Why                                                                                                                                                     |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Global and most per-route rate limits                            | **fail open**                                                                     | Availability; Cloudflare rate limiting stays in front                                                                                                   |
| Sign-in, sign-up, codes, admin login/MFA, public deletion limits | **fail closed: 503**                                                              | No unlimited password guessing or mail floods                                                                                                           |
| Login lockout check                                              | **fail closed: 503**                                                              | Same; recording/clearing failures never blocks                                                                                                          |
| Revocation check                                                 | **fail open**                                                                     | Locking everyone out is worse; exposure ≤ access-token lifetime (15 min); refresh tokens are checked in MongoDB, so a revoked session can't be extended |
| Entitlement cache                                                | miss → MongoDB                                                                    | Already tolerant                                                                                                                                        |
| AI quotas / daily budget                                         | fail closed                                                                       | Counter errors stop the AI call (`AI_UNAVAILABLE`); spend can't run away                                                                                |
| Queues (email, AI jobs, campaigns)                               | queue clients wait and retry (no command timeout); jobs resume when Redis is back | Not measured separately: an action that enqueues during the outage (e.g. password-reset email) may wait or fail; users retry                            |
| `/readyz`                                                        | 503                                                                               | Load balancers stop routing new traffic to the instance                                                                                                 |

Changes: `REDIS_COMMAND_TIMEOUT_MS` (1 s) on the API's command client; `whenRedisReady` fails
calls at once while disconnected (`src/core/redis/redis.ts`); `FailSafeStore` wraps the rate-limit
store (`src/core/middleware/rate-limit.ts`, `FAIL_CLOSED_LIMITERS`); fail-safe revocation list and
login throttle; worker connection errors logged once per queue per 10 s (was 64 lines in 35 s);
intentional 503s are logged as warnings, not reported as unexpected errors.
Tests: `test/unit/redis-outage.test.ts`.

**After** (two replicas behind nginx, Redis stopped for 35 s):

```
public_food     during  200×16 (max 5ms)       dashboard  during  200×16
nutrition_sync  during  200×16 (max 98ms)      refresh    during  200×4 (max 18ms)
login           during  503×3  (max 7ms)       readyz     during  503×16
```

Everything recovered within a second of Redis returning, with no restart.

## MongoDB failover

`rs.stepDown(30)` on the primary at 75 s into a 40 rps mixed run: mongo2 was elected, 0 of 4,204
requests failed, p95 106 ms, max 437 ms. The driver's retryable writes and reads (on by default)
cover the election. Syncs carry `Idempotency-Key` and per-item client ids (unique indexes), so a
client retry after a timeout can't double-log: the duplicate check over `food_log_entries` and
`workout_sessions` (grouped by user + client id) found none.

## Email

The API only enqueues; the worker sends with retries and backoff. With Mailpit stopped,
`POST /v1/auth/password/forgot` answered 202 in 18 ms, the job failed once, and the email was
delivered when SMTP came back.

## Razorpay

With fake plans configured and `RAZORPAY_API_BASE_URL` pointing at a closed port, checkout
answered `502 PAYMENT_PROVIDER_ERROR` ("The payment provider could not be reached. Nothing was
charged") immediately; no subscription row was created. Calls time out after 15 s if the network
blackholes instead. Missed webhooks are recovered by the reconcile job (every 6 hours, or
`POST /v1/admin/billing/reconcile`), which re-fetches subscription state; webhook replays are
de-duplicated by event id (covered by `test/integration/billing.test.ts`).

## AI provider

AI is off on the test stack (no key). Failure handling is covered by automated tests with the
scripted provider and a fake Anthropic client:

- timeouts, 5xx, overload (529) and 503 map to provider errors; a never-answering endpoint is cut
  off by the SDK timeout (`test/unit/claude-provider.test.ts`);
- plan generation falls back to the standard plan at once, without a retry storm
  (`test/integration/ai.test.ts` "provider outages fall back at once");
- chat answers 503 `AI_UNAVAILABLE` on provider failure, AI off or budget spent
  (`test/integration/coach.test.ts`);
- the daily budget breaker trips mid-job and resets the next UTC day (`ai.test.ts`,
  `ai-metering.test.ts`); the admin kill switch turns every AI feature off.

## Graceful shutdown

`docker stop` (SIGTERM via tini) on one of two API replicas during a 30 rps run: the process
closed the HTTP server, queues, Redis and MongoDB and exited 0 in 322 ms; nginx sent new requests
to the other replica; 0 of 1,480 requests failed. The worker finishes active jobs the same way.
Hard stop after `SHUTDOWN_TIMEOUT_MS` (10 s).
