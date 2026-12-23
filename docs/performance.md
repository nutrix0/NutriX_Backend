# Performance and load testing

## Assumptions (launch)

| Item               | Assumption                                                               |
| ------------------ | ------------------------------------------------------------------------ |
| Daily active users | 5,000                                                                    |
| Requests per DAU   | ~60/day (3–4 sessions: dashboard, logging, plans; offline syncs batched) |
| Daily requests     | ~300,000                                                                 |
| Peak               | evening peak ≈ 10× the daily average → **~35–50 rps**                    |
| Test target        | **3× peak ≈ 150 rps**, mixed profile below                               |

The mixed profile (`load/mixed.js`) weights what the apps actually call: 30% Today dashboard,
8% meal plan, 6% workout plan, 6% progress summary, 4% nutrition day, 3% entitlement, 3% unread
count, 17% public food/exercise/recipe pages, 9% nutrition sync, 4% workout sync, 4% progress
sync, 4% token refresh, 2% sign-in. Every virtual user is its own account with its own client IP
(as phones behind Cloudflare), so refresh-token rotation and per-IP limits behave as in real use.

## How to run

```bash
scripts/test-stack.sh up                       # isolated stack, never Atlas
STACK_API_REPLICAS=4 scripts/test-stack.sh compose up -d api lb
docker run --rm --network host -v "$PWD/load:/load" grafana/k6 run /load/mixed.js \
  -e RATE=150 -e DURATION=5m -e USERS=300 -e RUN=myrun
docker run --rm --network host -v "$PWD/load:/load" grafana/k6 run /load/probe.js   # per-endpoint
scripts/test-stack.sh down
```

`load/lib.js` refuses any non-local base URL unless `I_KNOW_THIS_IS_NOT_PROD=1` is set.

## Environment and its limits (read before trusting the numbers)

One 20-core / 30 GB workstation runs **everything**: three `mongod` (the replica set), Redis,
nginx, 1–6 API processes, the worker, k6 itself, and other unrelated jobs that were running at the
same time (browser end-to-end tests). Host load average reached 35 during the 150 rps runs, i.e.
the box was CPU-starved; the knee measured here is the host's, not a property of the code. Atlas
and a managed Redis on separate machines will behave differently (network latency higher, no
CPU contention). **Re-run this profile against staging on the chosen Atlas tier before launch.**

## Results

### Before (code at the start of Phase 11), 1 API process

| Run            | Target  | Achieved | p50    | p95     | p99     | Errors |
| -------------- | ------- | -------- | ------ | ------- | ------- | ------ |
| 150 rps, 5 min | 150 rps | 35 rps   | 5.69 s | 22.25 s | 29.44 s | 0.00%  |

One Node process saturated at ~35 rps (one core): requests queued, nothing failed.

### Bottlenecks found

1. **Repeated reads within one request.** Mongo profiler per endpoint (warm, one user):

   | Endpoint                      | Queries before | after |
   | ----------------------------- | -------------- | ----- |
   | `GET /dashboard/today`        | 35             | 23    |
   | `GET /progress/summary`       | 36             | 19    |
   | `GET /meal-plans/current`     | 8              | 6     |
   | `GET /workout-plans/active`   | 8              | 6     |
   | `POST /nutrition/sync`        | 35             | 32    |
   | `POST /workout-sessions/sync` | 35             | 28    |
   | `POST /progress/sync`         | 37             | 34    |

   The same user, profile, health profile (with decryption), date of birth, time zone, targets
   and active plan were loaded by 3–7 services each. Fix: a request-scoped read cache
   (`src/core/http/request-cache.ts`, AsyncLocalStorage) for GET/HEAD requests, plus a fresh
   scope for the read-only badge evaluation after a sync. Writes always read fresh.

2. **`Intl.DateTimeFormat` built per call** (`localDateIn`, `localTimeIn`): 3.2% of API CPU in the
   profile. Fix: one cached formatter per time zone.
3. **Indexes**: every profiled query used an index (`IXSCAN`); the only collection scan is the
   23-document `achievements` catalogue. No slow operations ≥ 50 ms at 80 rps. No index changes
   were needed.
4. **Payload limits**: sync bodies are capped by `BODY_LIMIT` (1 MB) and per-route item limits
   (zod); the k6 syncs (one item each, as the apps send them on change) are far below.

CPU per request (one process, `--cpus 1`, 40 rps mix including sign-ups): 24 ms before, 23 ms
after. The cache removes database round trips (and Mongo load) more than API CPU; argon2 hashing
for sign-ups and sign-ins is a large share of the CPU in this mix.

### After, scaled out behind nginx (TRUST_PROXY=2)

| Run                                                    | Target  | Achieved | p50    | p95    | p99    | Errors           | Notes                            |
| ------------------------------------------------------ | ------- | -------- | ------ | ------ | ------ | ---------------- | -------------------------------- |
| 4 replicas, 80 rps, 1 min                              | 80 rps  | 80 rps   | 25 ms  | 108 ms | 160 ms | 0.00%            | read p95 61 ms, write p95 150 ms |
| 4 replicas, 150 rps, 5 min                             | 150 rps | 83 rps   | 261 ms | 11.8 s | 25.8 s | 0.00%            | host load avg ~23                |
| 6 replicas, 150 rps, 5 min                             | 150 rps | 97 rps   | 190 ms | 14.4 s | 42.3 s | 0.14% (timeouts) | host load avg 35                 |
| 2 replicas, 40 rps, Mongo primary stepped down mid-run | 40 rps  | 40 rps   | 23 ms  | 106 ms | 162 ms | 0.00%            | see resilience.md                |

**Honest summary**: on this shared machine the stack serves **~80–90 rps with p95 ≈ 110 ms**,
about 2× the assumed peak. **3× (150 rps) was not reached** here: past ~90 rps the host itself runs
out of CPU (six API processes, three mongod and k6 on one box), latency queues up, and a few
requests time out. Adding API replicas beyond 4 didn't help, which points at the host and the
co-located `mongod` primary (up to 400% CPU) rather than the API tier.

### Sizing for production (estimate, to verify on staging)

- API: ~23 ms CPU per request → one vCPU sustains ~30–40 rps at healthy latency. 150 rps needs
  **4–6 API replicas of 1 vCPU** (or 3 × 2 vCPU with 2 processes each); autoscale on CPU > 60%.
- MongoDB: start at **Atlas M30** for the 3× target (M10/M20 for the launch peak), watch CPU and
  the profiler. The dashboard and progress summary aggregate streaks from raw logs on every
  call; if Mongo CPU is the limit, cache streaks per user per day (invalidate on sync).
- Redis: tiny load (rate-limit counters, revocation checks); any managed plan is enough.

## Rate limits under the load profile

- Global limit: `RATE_LIMIT_GLOBAL_PER_MIN` (300) per client IP, Redis-backed so it holds across
  replicas (verified: two replicas share counters; different client IPs get separate counters).
- Per-route limits (sync 60/min, workout sync 30/min, sign-in, sign-up 10/hour per IP, …) were
  never hit by realistic users in the profile; a single client looping faster is throttled with
  429 and `Retry-After`.
- **Behind proxies**: the API keys limits on `req.ip`, which is only right when `TRUST_PROXY`
  equals the number of proxies (Cloudflare + load balancer = 2) and the origin only accepts
  traffic from Cloudflare. With `TRUST_PROXY` too low every user shares the proxy's IP and the
  global limit throttles everyone; too high and clients can pick their own IP via
  `X-Forwarded-For`. The test stack runs the production shape (client → nginx → API, 2 hops).
- **Gap: carrier-grade NAT.** Indian mobile networks put many subscribers behind one public IPv4.
  300/min per IP is generous for one phone, but a busy CGNAT address could reach it. Recommended
  before launch: key the global limit by user id for requests with a valid access token (verify
  the token in the key generator) and keep per-IP for anonymous requests; meanwhile monitor 429s
  on authenticated routes. Not implemented in this phase.
