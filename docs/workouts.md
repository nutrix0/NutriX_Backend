# Workouts (Phase 4)

Exercise library, workout plans, offline session logging, personal records and progressive
overload. Everything here is deterministic: the same profile and history always give the same
plan and the same suggestions. AI-generated plans (Phase 6) will go through the same validator.

## Exercise library

- Content lives in [`content/exercises.json`](../content/exercises.json): 168 exercises with
  English and Hindi names, Hinglish search aliases (`baithak`, `dand`, …), muscles, movement
  pattern, equipment, home/gym, difficulty 1–5, impact, tracking type, contraindication tags,
  instructions, cues, common mistakes, and regressions/progressions/alternatives.
- `npm run content:exercises -- --check` validates the file with no database.
  `npm run content:exercises` imports it into the database in `.env`. Import upserts by slug,
  publishes, and resolves relations by id. `--retire-missing` soft-deletes exercises that
  were removed from the file; plans and history keep their ids. `--reviewed-by "Name"` records
  who reviewed the content.
- **Media**: no images or videos ship yet. `media.license` is `none`, and clients show a
  movement-pattern illustration instead. Licensed media is a content workstream: see "Costs" below.
- **Review needed**: a certified trainer or physiotherapist should review the contraindication
  tags before launch. The tags are deliberately conservative, since a tag only removes an
  exercise for people whose screening produced the same constraint.

### Contraindications

Screening (Phase 3) produces constraint tags such as `no_wrist_loading` or
`no_deep_loaded_knee_flexion`. An exercise carrying the same tag is **excluded** for that user:

- The plan builder never picks it.
- `GET /v1/exercises` marks it `safeForUser: false` with reasons.
- A custom plan containing it is refused with `422 PLAN_INVALID` and `exercise_contraindicated`.

The intensity cap from the targets has two further effects:

- **Impact**: `low` allows low impact only, and `moderate` excludes high impact.
- **RPE ceiling**: 6 for `low`, 8 for `moderate`, 10 for `high`.

## Plan builder (`src/engine/workout/builder.ts`)

1. **Split** by days per week, level, goal and intensity:

   | Situation                   | Split                                               |
   | --------------------------- | --------------------------------------------------- |
   | 1–3 days                    | Full body A/B                                       |
   | 4 days                      | Upper/lower                                         |
   | 5 days                      | Push/pull/legs plus upper/lower                     |
   | 6–7 days                    | Push/pull/legs twice (day 7 is mobility)            |
   | Beginners on 4 or more days | 3 strength days, the rest light cardio and mobility |
   | Low intensity cap           | Gentle circuits                                     |
   | Mobility goal               | Mobility days                                       |

   For endurance goals on 3 or more days, one strength day becomes a cardio day.

2. **Slots**: each day type has prioritised movement slots (squat, push, pull, hinge, core, …).
   Each slot takes the best-scoring _eligible_ exercise. To be eligible, an exercise must be:
   - safe for the user's screening;
   - possible with their equipment at home or the gym;
   - within their level.

   Ties are broken by slug, so the output is deterministic. If no exercise fits a slot, a related pattern is tried.

3. **Prescription** by goal: sets, reps or time, rest and target RPE.
   - **Strength**: 4–6 reps on main lifts (8–12 for beginners).
   - **Hypertrophy**: 6–10 reps on main lifts, 10–15 on accessories.
   - **Fat loss and general fitness**: 8–15 reps.
   - **Week 1** is a ramp-in at about 60% of the sets.
4. **Time**: each day must fit the session length. The estimate covers warm-up, work, rest and
   transitions. When a day is too long, the builder gives up the least important things first:
   1. sets above 2;
   2. low-priority exercises (at least 2 exercises are kept);
   3. remaining sets down to 1;
   4. shorter holds and rests.
5. **Volume**: weekly hard sets per muscle (primary muscles count 1 per set, secondary muscles
   ½) are balanced towards the target range from the targets.
   - Accessories are trimmed first. Main lifts keep at least 3 sets.
   - Sets are added where a muscle is under the range and time allows.

Tested guarantees (`test/unit/workout-engine.test.ts`):

- Every goal × experience × location × 1–7 days × every session length (3,528 combinations) gives a plan with **no validation errors**.
- 1,500 random screenings (any constraint tags, any intensity cap, any equipment) never give a contraindicated or above-cap exercise, an RPE above the cap, or more than 40 weekly sets for any muscle.
- The output is identical across runs and library order.

## Validator (`src/engine/workout/validator.ts`)

The same rules apply to template, custom and (later) AI plans.

**Errors** block saving:

- unknown exercise;
- contraindicated exercise;
- impact above the cap;
- RPE above the cap;
- missing or inverted rep or time target;
- empty day;
- duplicate or unknown schedule entries;
- a day over 180 minutes;
- more than 40 weekly sets for one muscle.

**Warnings** are saved and shown:

- missing equipment;
- a gym exercise for a home user;
- above the user's level;
- over the session length;
- weekly volume outside the target range;
- the same muscles trained hard on back-to-back days;
- a schedule that differs from the profile;
- a day that isn't scheduled.

Plans are re-validated **on every read** against the current profile and health answers. If a
new injury makes an exercise unsafe, the active plan shows an error, and the client offers a swap.

## Progression (`src/engine/workout/progression.ts`)

Double progression, applied to the last session or two:

| Situation                                                                                    | Suggestion (`kind`)                                                                                                                                      |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every prescribed set reached the top of the rep range, and RPE was no more than target + 0.5 | Add load (`increase_load`): the increment is 5 kg for barbell or machine lower-body work, 2.5 kg for upper-body work and dumbbells, 4 kg for kettlebells |
| Two sessions in a row with a set below the bottom of the range                               | ~10% deload (`deload`)                                                                                                                                   |
| Anything else                                                                                | Same load, aim for more reps (`add_reps`)                                                                                                                |
| Bodyweight exercise at the top of the range                                                  | Move to the progression exercise (`progress_exercise`), or +2 reps                                                                                       |
| Timed hold at the top of the range                                                           | +5 s, up to 120 s (`add_time`)                                                                                                                           |
| No history                                                                                   | Starting prescription (`start`)                                                                                                                          |

- **e1RM**: Epley formula, only from sets of 1–12 reps.
- **Personal records**: `max_weight`, `e1rm`, `max_volume_session`, `max_reps` (bodyweight),
  `best_time` (holds) and `max_distance`.
  - Warm-ups never count.
  - The first value ever logged is a _baseline_, not a celebrated record.
  - The timeline is recomputed from all completed sessions whenever a session is synced or
    deleted, so edits and deletes stay correct.

## Offline sync

Workouts are logged on the device without a connection and uploaded later:

```
POST /v1/workout-sessions/sync
Idempotency-Key: <8–100 chars, e.g. a ULID per upload attempt>
{ "sessions": [ { "clientId": "<ULID>", "startedAt": "...", "endedAt": "...", "status": "completed",
                  "exercises": [ { "exerciseId": "...", "sets": [ { "clientSetId": "s1", "setType": "working",
                  "weightKg": 20, "reps": 12, "rpe": 7 } ] } ], "clientUpdatedAt": "..." } ] }
```

- **Two layers of idempotency**:
  1. The `Idempotency-Key` response is stored for 24 hours. A retry with the same key and body
     gets the same response, with `Idempotent-Replayed: true`. The same key with a different
     body is refused with `422 IDEMPOTENCY_KEY_REUSED`.
  2. Sessions are upserted by `(user, clientId)`. Uploading a session again is `unchanged`.
- **Conflicts**: the later `clientUpdatedAt` wins. An older edit is reported as `stale`, and
  the server copy is kept.
- **Per-session results**: `created`, `updated`, `unchanged`, `stale` or `rejected` (with field
  errors). One bad session never fails the batch.
- **New records** set by the uploaded sessions come back in `newRecords`, for a celebration screen.
- **Local date**: the device's `localDate` is used unless it is more than a day from the date
  the server computes in the user's time zone.
- **Limits**:
  - batch: 20 sessions, 40 exercises per session, 50 sets per exercise;
  - session length: up to 12 hours;
  - age: up to 2 years old, and up to 36 hours in the future (device clock drift).

## Endpoints

| Method       | Path                                                                        | Purpose                                                                         |
| ------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| GET          | `/v1/public/exercises` · `/v1/public/exercises/{slug}`                      | Library for SEO pages (no auth, cacheable)                                      |
| GET          | `/v1/exercises` · `/v1/exercises/{idOrSlug}`                                | Library with `safeForUser` / `fitsSetup` and reasons                            |
| GET          | `/v1/exercises/{idOrSlug}/history`                                          | Your sets over time, e1RM, records                                              |
| GET          | `/v1/workout-plans/active` · `/v1/workout-plans` · `/v1/workout-plans/{id}` | Plans (ETag header)                                                             |
| POST         | `/v1/workout-plans/from-template`                                           | Build a plan from your profile and make it active                               |
| POST         | `/v1/workout-plans`                                                         | Custom plan (`activate: true` to make it active)                                |
| PATCH        | `/v1/workout-plans/{id}`                                                    | Edit (`If-Match` required: `428` without, `412` if stale)                       |
| POST         | `/v1/workout-plans/{id}/activate`                                           | Activate (archives the previous plan, restarts week 1)                          |
| DELETE       | `/v1/workout-plans/{id}`                                                    | Delete a draft or archived plan                                                 |
| GET          | `/v1/workout-plans/{id}/items/{itemId}/alternatives`                        | Safe swap candidates                                                            |
| POST         | `/v1/workout-plans/{id}/items/{itemId}/swap`                                | Swap an exercise                                                                |
| GET          | `/v1/workouts/today`                                                        | Today's workout in your time zone, last performance and suggestion per exercise |
| GET          | `/v1/workouts/calendar?from&to`                                             | Scheduled vs logged (at most 92 days)                                           |
| GET          | `/v1/workouts/overload-suggestions`                                         | Next-session targets for the whole plan                                         |
| GET          | `/v1/workouts/volume?weeks=4`                                               | Weekly hard sets per muscle vs the target range                                 |
| POST         | `/v1/workout-sessions/sync`                                                 | Offline upload (Idempotency-Key required)                                       |
| GET / DELETE | `/v1/workout-sessions` · `/v1/workout-sessions/{id}`                        | History                                                                         |
| GET          | `/v1/personal-records`                                                      | Current records per exercise                                                    |

**Starter plan**: when onboarding completes, a template plan is created automatically. If that
fails, onboarding still succeeds, and `POST /v1/workout-plans/from-template` can be called later.

## Costs

Nothing in this phase uses a paid service. Two content items will need decisions before launch:

- **Exercise media.** There are three options:
  1. Film our own: a trainer, a model and a day of studio time.
  2. License a stock library: typically a one-off or yearly fee per exercise set.
  3. Commission illustrations.

  Media URLs go in `media`, and clients already handle `thumbnailUrl: null`.

- **Trainer or physio review** of the contraindication tags.
