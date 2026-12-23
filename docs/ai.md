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

| Path                                               | What                                                                                         |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `src/ai/types.ts`                                  | `AiProvider` interface, requests, results, typed failures (`AiCallError.reason`)             |
| `src/ai/claude.provider.ts`                        | Anthropic SDK adapter: structured output, prompt caching, refusals, server-side fallback     |
| `src/ai/disabled.provider.ts`                      | Used when no key is set; every call fails with `not_configured`                              |
| `src/ai/ai.service.ts`                             | Gate (configured? budget left?) and metering of every call, success or failure               |
| `src/ai/prices.ts`                                 | Price table in micro-USD per million tokens (cache writes 1.25×, reads 0.1×, long context)   |
| `src/ai/quota.ts` · `counters.ts` · `windows.ts`   | Per-tier quotas on Redis counters (UTC day, Monday week, month)                              |
| `src/ai/budget.ts`                                 | Daily spend breaker (`AI_DAILY_BUDGET_USD`)                                                  |
| `src/ai/usage.model.ts`                            | `ai_usage` ledger: one row per model call (tokens, cost, outcome, latency; 400-day TTL)      |
| `src/ai/prompts/*.v1.ts`                           | Versioned prompts and output schemas (`meal-plan@1`, `workout-plan@1`)                       |
| `src/ai/generation/`                               | Jobs (`ai_jobs`, 30-day TTL), BullMQ queue, the generation pipeline, provenance fields       |
| `src/engine/ai/safety-screen.ts`                   | Deterministic message pre-screen for the coach chat (pure, no model)                         |
| `src/ai/prompts/coach-chat.v1.ts`                  | Coach system prompt (`coach-chat@1`, en/hi), fallbacks, memory extraction (`coach-memory@1`) |
| `src/modules/coach/`                               | Conversations, streamed turns with the tool loop, tools, proposals, memories, routes         |
| `src/engine/ai/meal-picks.ts` · `workout-picks.ts` | Pure checks of a model draft against the catalogue and the variety rules                     |
| `evals/`                                           | Live evals; run only by hand with a key (`RUN_LIVE_EVALS=1 npm run evals`)                   |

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

## Coach chat

`POST /v1/coach/conversations/{id}/messages` with `Idempotency-Key` and
`{ clientMessageId, content }` (1–2000 characters). Checks, in order; nothing is stored when one
fails:

1. **Safety screen** (always, even when AI is off or not consented). `escalate` or `refuse`: the
   user message and the fixed bilingual response are stored with `safety: { action, category }`,
   no model is called and no quota is used. Logged by category and rule only.
2. **AI available**: no key or daily budget spent → `503 AI_UNAVAILABLE` (`Retry-After` for the
   budget). Chosen over a canned reply so the app can show a clear "coach unavailable" state.
3. **`ai_processing` consent** → `403 CONSENT_REQUIRED`.
4. **Quota** (one use per message, whatever the number of tool rounds) → `429 AI_QUOTA_EXCEEDED`.

Then the reply streams. Send `Accept: application/json` to get the finished `CoachReply` instead.

### Events (`text/event-stream`)

Each event is `event: <name>` plus one `data:` line of JSON; lines starting with `:` are
heartbeats (every 15 s).

| Event      | Data                                                    | Meaning                                                                                 |
| ---------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `delta`    | `{ text }`                                              | Reply text in order; append                                                             |
| `tool`     | `{ id, name, ok }`                                      | A tool ran (after it finished)                                                          |
| `proposal` | `CoachProposal`                                         | A validated suggestion card                                                             |
| `done`     | `CoachReply`                                            | Stored `userMessage` and `message`, `proposals`, `safety`, `usage`, `quota`, `replayed` |
| `error`    | `{ code: "AI_UNAVAILABLE", reason, detail, retryable }` | The reply failed after streaming began; the user message is `failed`                    |

`done.message.content` is the stored reply: replace the streamed text with it (after a refusal it
is the fixed fallback; after a tool-round limit or an interruption it ends with an apology).
`message.note` says why (`refused`, `max_tokens`, `tool_limit`, `interrupted`, `empty`).

**Retries.** The same `clientMessageId` and text replay the stored reply (one `delta`, any
`proposal`s, `done` with `replayed: true`; JSON mode adds `Idempotent-Replayed: true`) without a
model call. Different text, or the same key for another message, is `422 IDEMPOTENCY_KEY_REUSED`.
While the first attempt runs: `409 IDEMPOTENCY_IN_PROGRESS`. A `failed` message can be resent with
the same id; if no answer was produced its quota use was refunded.

### Context

- **System prompt** `coach-chat@1` in the app language (en or hi), cached: persona and style,
  non-medical scope (no diagnosis, medication or disease diets), safety rules, hidden-calorie
  rule, prompt-injection rules, and how tools and proposals work. The reply follows the language
  of the user's message.
- **User context** (fresh each turn, not cached): date and time zone, goal and target weight,
  activity, training setup, diet type, daily targets (no calories when they are hidden for the
  user), medical clearance pending, today's workout and food, water, adherence this week. Never
  the name, email, date of birth or ids.
- **Memories** (with `ai_memory` only), newest 20.
- **History**: the last 6 model-answered exchanges, at most 12,000 characters, oldest dropped
  first. Safety-screened and refused exchanges are left out.

### Tools

Run on the server for the signed-in user only (inputs never carry a user id; ids are resolved
against the user's own active plans), validated with Zod before running (eager input streaming),
and capped at 6,000 characters per result. At most 4 model calls per reply; errors go back to the
model as `is_error` results.

| Tool                  | Returns                                                                               |
| --------------------- | ------------------------------------------------------------------------------------- |
| `get_today`           | Today's workout (exercises, next targets, done or not), food logged vs targets, water |
| `get_targets`         | Calories (unless hidden), macros, water, training, goal estimate, clearance pending   |
| `get_workout_plan`    | Active plan: schedule and days with `itemId`, `exerciseId`, sets, reps, rest          |
| `get_meal_plan_day`   | One day of this week's meal plan (items with `index`, `itemId`, portion, protein)     |
| `search_foods`        | Library items that suit the user (diet, allergies, restrictions), at most 8           |
| `search_exercises`    | Exercises safe for the user and their setup, at most 8                                |
| `get_progress`        | Weekly sessions and sets per muscle, personal records, last 7 days of food and water  |
| `propose_plan_change` | Creates a pending proposal (below); the model is told nothing has changed             |

### Proposals

`propose_plan_change` takes one of:

- `targets`: `goal`, `targetWeightKg` (null removes it) and/or `activityLevel`. Checked with the
  targets engine (`/targets/preview` logic: safety limits, health answers); the card shows the new
  targets and the deltas. A change that changes nothing is refused.
- `meal_swap`: `date`, `slot`, `itemIndex`, `newItemId` in this week's plan. Must be one of the safe
  alternatives the meal planner offers; otherwise the tool result lists valid ones.
- `exercise_swap`: `planItemId`, `newExerciseId` in the active workout plan. Must be one of the
  library's safe alternatives for that slot.

At most 3 per reply; an identical pending one is reused. They live in `coach_proposals`, are
listed by `GET /v1/coach/proposals` and **expire after 7 days** (`PROPOSAL_EXPIRED`); decided or
expired ones are deleted 30 days after expiry.

`POST /v1/coach/proposals/{id}/accept` re-validates and applies through the normal services: the
profile update that recomputes targets, or the meal and workout swap (version-checked, the same
validators as manual edits). If the plan moved on (the item was changed, a new week's plan, the
safety rules now say no) the proposal becomes `stale` and the answer is `409 PROPOSAL_STALE`;
nothing is changed. `reject` marks it rejected. Nothing is ever applied without the user.

### Memories

Only with the `ai_memory` consent. After a normal reply, one small structured call
(`coach-memory@1`, default model, effort `low`, metered as `coach_chat` with `attempt: "memory"`;
no quota) proposes at most 3 durable facts from the user's message. Facts that look medical,
sensitive or identifying (diagnoses, medicines, symptoms, pregnancy, crises, contact details) are
dropped by a blocklist and the safety screen, whatever the model returned. Each is stored once
(hash of the normalised text) with its source message, up to 50 per user.

`GET /v1/coach/memories` lists them (`enabled` shows the consent), `DELETE /v1/coach/memories/{id}`
forgets one, `DELETE /v1/coach/memories` all. **Withdrawing `ai_memory` deletes them all** (consent
withdrawal hook).

### Privacy and storage

| Collection            | Holds                                                                        | Removed by                                                  |
| --------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `coach_conversations` | Title (from the first message), counts                                       | `DELETE /coach/conversations/{id}`, account deletion        |
| `coach_messages`      | User text and replies, safety category, model, prompt version, token summary | Conversation delete, account deletion                       |
| `coach_proposals`     | Validated change and card preview                                            | Conversation delete, 30 days after expiry, account deletion |
| `coach_memories`      | Up to 50 short facts with the source message id                              | User delete, `ai_memory` withdrawal, account deletion       |
| `ai_usage`            | One row per model call (`refId` = the reply's message id); never text        | 400-day TTL                                                 |

`CoachService.deleteForUser` removes the four coach collections for a user. The model sees the
user's own messages and the context above; prompts are not stored in the ledger.

## Turning it on

1. Create an API key in the Claude Console and set a spend limit there.
2. Put `ANTHROPIC_API_KEY=...` in the server's `.env` (never in git, never in chat).
3. Optionally set `AI_DAILY_BUDGET_USD`, `AI_MODEL_DEFAULT`, `AI_MODEL_ESCALATION`.
4. Restart the API and the worker. The startup log line `ai provider` shows `ai: "enabled"`.
5. Before launch, run the evals and record the baseline:
   `RUN_LIVE_EVALS=1 EVAL_MAX_USD=0.5 npm run evals` (writes `evals/results/`, gitignored).

## Tests

All tests run without a key or network. `test/support/ai.ts` has a `ScriptedProvider` (scripted
answers, refusals, failures and chat turns with tool calls), an in-memory counter store and a
manual job queue. `test/integration/coach.test.ts` covers the SSE and JSON protocols, the safety
screen, AI off, consent, quota, tool loops, IDOR, proposals, memories, retries and deletion.
`test/unit/claude-provider.test.ts` runs the real adapter against a fake `fetch` to check request
shape, beta header, fallbacks, error mapping and streaming.
