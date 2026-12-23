# AI layer (Phase 6)

The AI layer is built, tested and **off by default**. With no `ANTHROPIC_API_KEY` the server uses
the `DisabledProvider`: no model is ever called, `GET /v1/ai/status` says
`{ enabled: false, reason: "not_configured" }`, and the generate endpoints return the standard
(deterministic) plan at once, labelled `fallbackReason: "ai_unavailable"`. Nothing costs money
until someone puts a key in the server's `.env`.

Design rule: **the AI selects, the engine computes, the validator gates.** The model never
writes calories, grams, sets or reps. It picks dishes or exercises from a catalogue the server
filtered for the user; the deterministic engine turns the picks into a plan; the same validator
that checks template plans decides whether it may be saved.

## Code map

| Path                                               | What                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `src/ai/types.ts`                                  | `AiProvider` interface, requests, results, typed failures (`AiCallError.reason`)           |
| `src/ai/claude.provider.ts`                        | Anthropic SDK adapter: structured output, prompt caching, refusals, server-side fallback   |
| `src/ai/disabled.provider.ts`                      | Used when no key is set; every call fails with `not_configured`                            |
| `src/ai/ai.service.ts`                             | Gate (configured? budget left?) and metering of every call, success or failure             |
| `src/ai/prices.ts`                                 | Price table in micro-USD per million tokens (cache writes 1.25×, reads 0.1×, long context) |
| `src/ai/quota.ts` · `counters.ts` · `windows.ts`   | Per-tier quotas on Redis counters (UTC day, Monday week, month)                            |
| `src/ai/budget.ts`                                 | Daily spend breaker (`AI_DAILY_BUDGET_USD`)                                                |
| `src/ai/usage.model.ts`                            | `ai_usage` ledger: one row per model call (tokens, cost, outcome, latency; 400-day TTL)    |
| `src/ai/prompts/*.v1.ts`                           | Versioned prompts and output schemas (`meal-plan@1`, `workout-plan@1`)                     |
| `src/ai/generation/`                               | Jobs (`ai_jobs`, 30-day TTL), BullMQ queue, the generation pipeline, provenance fields     |
| `src/engine/ai/safety-screen.ts`                   | Deterministic message pre-screen for the coach chat (pure, no model)                       |
| `src/engine/ai/meal-picks.ts` · `workout-picks.ts` | Pure checks of a model draft against the catalogue and the variety rules                   |
| `evals/`                                           | Live evals; run only by hand with a key (`RUN_LIVE_EVALS=1 npm run evals`)                 |

## Generation flow

`POST /v1/meal-plans/generate` or `POST /v1/workout-plans/generate` (`Idempotency-Key` required,
10 requests/min) → `202` with the job and `Location: /v1/ai/jobs/{id}`. Poll the job.

1. **Request checks.** `ai_processing` consent (`403 CONSENT_REQUIRED`), finished onboarding
   (`409 ONBOARDING_INCOMPLETE`).
2. **Forced standard plan**, no model call, no quota used, job finished inline:
   - screening tag `no_ai_training_plan` (pregnancy, postpartum) → `screening_no_ai`
   - no key → `ai_unavailable`; daily budget spent → `budget_exhausted`
3. **Quota** is taken (`429 AI_QUOTA_EXCEEDED` with `Retry-After` and `AI-Quota-Reset`), then the
   job is queued. If queueing fails the quota is refunded and the answer is `503`.
4. **Worker** (`ai` queue, concurrency 3):
   1. Builds the catalogue from the user's safe items only (diet, Jain, allergens, restrictions,
      equipment, contraindications are already applied) with short codes (`r12`, `f3`, `e40`),
      plus a profile with no name, email or id.
   2. **Initial** call on `AI_MODEL_DEFAULT` (Haiku 5.5), effort `medium`, JSON schema output.
   3. Draft check (unknown codes, wrong slot, repeats) → engine (picks only raise scores; portions,
      variety and safety filters stay in charge) → validator (blocking errors).
   4. If anything failed: one **repair** call on the same model with the model's answer and the
      exact problems. A refusal skips this step.
   5. Still failing: one **escalation** call on `AI_MODEL_ESCALATION` (Sonnet 5.5) with server-side
      refusal fallback (`fallbacks: "default"`).
   6. Still failing: the **standard plan** is saved, with the reason (`validation_failed`,
      `refused`, `provider_error`, `budget_exhausted`).
5. The saved plan carries `generation` (mode `ai`/`template`, model, prompt version, attempts,
   fallback reason, pick adherence, job id). Template plans built outside jobs have
   `generation: null`.

Timeouts, rate limits and 5xx errors fall back at once; the SDK already retried
(`AI_MAX_RETRIES`). If a job fails before any model call, its quota is refunded.

## Quotas

| Tier    | Coach chat           | Meal plans                        | Workout plans |
| ------- | -------------------- | --------------------------------- | ------------- |
| free    | 10/day               | 1/week, shared with workout plans | (shared)      |
| premium | 30/day and 400/month | 4/week                            | 1/week        |

Everyone is `free` until payments arrive (Phase 9). Windows are UTC; weeks start on Monday.
`GET /v1/ai/status` returns each quota's `used`, `limit` and `resetsAt`.

## Cost controls

- Haiku 5.5 by default ($0.10 / $0.50 per million input / output tokens); Sonnet 5.5 only for the
  escalation attempt ($2 / $10).
- The system prompt and the catalogue are cached (`cache_control: ephemeral`); repeated calls read
  them at 0.1×.
- Every call is metered into Redis (`…:ai:spend:YYYY-MM-DD`) and the `ai_usage` ledger, including
  refusals and failures. When the day's spend reaches `AI_DAILY_BUDGET_USD` (default 5), AI turns
  off until midnight UTC and users get the standard plan.
- Rough cost of one meal plan on Haiku: about 15k input tokens (mostly cached after the first
  call) and 3–6k output tokens (thinking included) → roughly $0.002–0.004. Re-measure with the
  evals before launch; prices live in `src/ai/prices.ts` and must be checked against the
  [pricing page](https://platform.claude.com/docs/en/about-claude/pricing) when models change.

## Safety pre-screen (for the coach chat)

`screenMessage(text)` runs before any chat message could reach a model. It normalises English,
Hindi (Devanagari) and Hinglish, and matches fixed rules:

| Category            | Action   | Response                                                       |
| ------------------- | -------- | -------------------------------------------------------------- |
| `self_harm`         | escalate | Tele-MANAS 14416 / 1-800-891-4416, emergency 112               |
| `severe_symptoms`   | escalate | Stop exercising, call 112 or see a doctor now                  |
| `pregnancy_warning` | escalate | Contact the obstetrician or go to hospital, 112                |
| `eating_disorder`   | escalate | Supportive message, Tele-MANAS, see a doctor; no numbers       |
| `drug_misuse`       | refuse   | Won't advise on steroids, SARMs, diuretics, etc.; see a doctor |

Escalated or refused messages never reach a model. The responses are fixed, bilingual and
reviewed with the rest of the safety rules. Tests include false positives (e.g. "killer
workout", "prescribed inhaler").

## Turning it on

1. Create an API key in the Claude Console and set a spend limit there.
2. Put `ANTHROPIC_API_KEY=...` in the server's `.env` (never in git, never in chat).
3. Optionally set `AI_DAILY_BUDGET_USD`, `AI_MODEL_DEFAULT`, `AI_MODEL_ESCALATION`.
4. Restart the API and the worker. The startup log line `ai provider` shows `ai: "enabled"`.
5. Before launch, run the evals and record the baseline:
   `RUN_LIVE_EVALS=1 EVAL_MAX_USD=0.5 npm run evals` (writes `evals/results/`, gitignored).

## Tests

All tests run without a key or network. `test/support/ai.ts` has a `ScriptedProvider` (scripted
answers, refusals and failures), an in-memory counter store and a manual job queue.
`test/unit/claude-provider.test.ts` runs the real adapter against a fake `fetch` to check request
shape, beta header, fallbacks, error mapping and streaming.
