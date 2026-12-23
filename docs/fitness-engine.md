# Fitness engine, safety screening and targets (Phase 3)

How NutriX turns a profile and health answers into daily targets, and how clients should use them. The exact rules and limits, generated from code, are in [safety-rules.md](safety-rules.md). That file is the document a physician and a registered dietitian sign off.

## The engine (`src/engine/`)

The engine is plain TypeScript functions with no database, HTTP, clock or randomness. ESLint enforces this: the folder may not import I/O packages or app modules, nor call `new Date()`, `Date.now()` or `Math.random()`. The same inputs always give the same output, so results can be cached, compared, tested exhaustively and reused by the AI layer (Phase 6), which validates model output against it.

| File         | What it does                                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `energy.ts`  | Mifflin-St Jeor BMR, activity factors, TDEE, the maintenance error band, kcal ↔ kg/week                                                              |
| `body.ts`    | BMI and waist risk with Asian/Indian cut-offs, healthy weight range                                                                                  |
| `targets.ts` | `computeTargets(inputs, safety)`: calories, macros, fibre, water, training volume and intensity, indicators, goal estimate, notes. Holds `LIMITS`    |
| `safety.ts`  | `assessSafety(answers)`: the rule table → risk level, constraint tags, clearance, referrals                                                          |
| `trend.ts`   | Weight-trend maths for progress tracking (Phase 7): time-aware EMA, least-squares rate with a 95% confidence interval                                |
| `vocab.ts`   | Goals, levels, conditions, constraint tags and other enums. The API's request schemas are built from these lists, so the engine and API can't drift. |

`ENGINE_VERSION` and `SAFETY_VERSION` change whenever a number or rule changes. Both are stored with every result.

### How the calorie target is chosen

1. BMR from Mifflin-St Jeor. If sex is "prefer not to say", the mean of the male and female constants is used and the error band widens.
2. Maintenance (TDEE) = BMR × activity factor.
3. Goal adjustment:
   - Weight or fat loss: a planned rate (0.5 or 0.4 kg/week), then capped at 0.75 kg/week, at 1% of body weight per week, and at 20% of maintenance (25% at BMI ≥ 30, 10% with `mild_deficit_only`). With `no_deficit`, or when BMI is under 18.5, there is no deficit at all.
   - Muscle gain: +250 kcal (maintenance at BMI ≥ 25, i.e. recomposition). Weight gain: +400 kcal.
   - Other goals: maintenance.
4. Rounded **up** to 10 kcal, so rounding never creates or deepens a deficit.
5. Never below the floor: max(BMR, 1,200 kcal women / 1,500 men / 1,350 unspecified). If the floor is above maintenance, the plan is maintenance and the note says activity will drive progress.

The response also carries `maintenanceRange` (the estimate's error band, about ±13%) and `calorieRange` (a ±5% day-to-day window that never dips below the floor). Show the target as a range, not a precise number.

### Tested guarantees

`test/unit/engine.test.ts` runs property-based tests (fast-check, 3,000 random profiles × random safety contexts per property). Across all inputs the API accepts, these must hold:

- Calories and the bottom of the calorie range are never below the floor.
- Deficits never exceed the fraction cap and planned loss never exceeds 0.75 kg/week or 1% of body weight per week. `no_deficit` and underweight users get no deficit.
- Surpluses stay at or below 500 kcal unless the floor sets calories.
- Protein never exceeds 2.2 g/kg, 2.0 g/kg of body weight by goal, or 35% of calories. With `protein_rda_only` it stays at the ICMR-NIN RDA (0.83 g/kg).
- Macros add up to the calorie target (within rounding), water is 2–4.5 l, beginners get ≤ 10 hard sets per muscle per week, and only a low-risk user can get `high` intensity.
- The output is deterministic and every number is finite.

Breaking the floor rule on purpose makes four tests fail, which shows the properties have teeth.

## Safety screening

`PUT /v1/health-profile` runs `assessSafety` on the answers. The result:

| Field               | Meaning                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `riskLevel`         | `low`, `moderate` or `high`: the highest level of any matching rule. `unassessed` if no answers.    |
| `requiresClearance` | A rule needs a doctor's clearance and the user hasn't attested it (`doctorClearance: true`).        |
| `constraintTags`    | Restrictions for plans, e.g. `no_deficit`, `intensity_low_only`, `no_overhead`, `protein_rda_only`. |
| `referrals`         | `doctor`, `obstetrician` or `mental_health` (Tele-MANAS 14416), with a localized message.           |

The tags and matched rules can reveal a condition (`hide_calorie_numbers` implies an eating-disorder history), so the assessment is **encrypted** with the user's data key, like the answers. Only `riskLevel` and `requiresClearance` are stored in the clear, for aggregate counts. The database validator rejects a plaintext `constraintTags` field or an unencrypted `assessmentEnc`. This is stricter than plan doc 03, which had the tags in the clear (see [ADR 0005](adr/0005-deterministic-engine-and-targets.md)).

Answers saved before Phase 3 are assessed the first time they're read, and so are assessments from an older `SAFETY_VERSION`.

Movement tags (`no_jumping`, `no_heavy_spinal_loading`, …) will be matched against exercise contraindication tags in Phase 4.

## Profile rules

Saving onboarding steps or `PATCH /v1/profile` now also enforces, as `400 VALIDATION_FAILED`:

- A weight-loss or fat-loss goal is refused when BMI is below 18.5 (path `body.goal.goal`).
- A target weight below BMI 18.5 is refused, and the message gives the minimum in kg (path `body.goal.targetWeightKg`).

The body step accepts an optional `waistCm` for the waist-risk indicator.

## Targets API

| Endpoint                   | What it does                                                                                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/targets/current`  | Current targets plus a `safety` summary. `409 ONBOARDING_INCOMPLETE` before onboarding is done.                                                                                                                             |
| `GET /v1/targets/history`  | Past targets, newest first. `limit` (1–100, default 20) and an opaque `cursor` from `nextCursor`.                                                                                                                           |
| `POST /v1/targets/preview` | What-if: send only the fields to change (`body.currentWeightKg`, `activity.activityLevel`, …; `goal.targetWeightKg: null` clears it). Returns the preview, current targets and the deltas. Nothing is saved. 60 per minute. |

Targets are recomputed and a history row is added (`reason`):

- `onboarding` when onboarding completes;
- `profile_update` or `goal_change` when a section the engine reads changes (basics, body, goal, activity, workout; diet and lifestyle don't count);
- `health_update` when health answers are saved;
- `recalculation` on read if anything else changed, such as a birthday or a new engine version.

A row is added only when the inputs actually changed (`inputsHash`). Withdrawing `health_data_processing` deletes the health profile **and every target row computed with health data**, then recomputes without it.

### Client notes

- Show calories as a range, and show each `notes[].message`. They're short, localized (en/hi) and explain why a number is what it is.
- If `display.showCalorieNumbers` is false, hide calorie numbers by default and lead with food-quality and habit guidance. Let the user opt in to seeing numbers from settings.
- If `safety.requiresClearance` is true, show the clearance message from `GET /v1/health-profile` and keep the workout UI to low-intensity options.
- Present BMI and waist as indicators with the cut-offs used, never as a diagnosis. The health disclaimer stays visible on these screens.
- After a profile edit, read `GET /v1/targets/current` again. Use `POST /v1/targets/preview` for sliders or "what if" screens before saving.

## Not in this phase

- Android and web screens for profile, targets and settings. The roadmap pairs each backend phase with its Android screens, but the mobile app hasn't been started yet; these endpoints are ready for it.
- Clinical sign-off of the rule table and limits (the sign-off table is at the end of [safety-rules.md](safety-rules.md)).
- Weekly automatic adjustments from weigh-ins (`trend.ts` is ready; it's wired up with body metrics in Phase 7).
