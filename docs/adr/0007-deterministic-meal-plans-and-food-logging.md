# ADR 0007: Deterministic meal plans, computed recipe nutrition and server-side food logging

- Status: accepted
- Date: 2026-12-26

## Context

Phase 5 needs a weekly Indian meal plan for every user (free tier included, AI unavailable or
failing included) that respects diet type, Jain rules, allergies, restrictions and health
screening, and food logging that works offline. Nutrition numbers are estimates; showing false
precision, or calorie numbers to someone screened for an eating-disorder history, causes harm.

## Decisions

1. **The deterministic planner is the baseline; AI is an add-on.** `buildMealPlan` in
   `src/engine/nutrition/` is pure and seeded (`userId:weekStart`). It's the plan every user gets
   and the fallback for later AI plans, and it's tested over every diet × allergen × Jain ×
   restriction × meals-per-day × calorie combination on the real content in CI.
2. **One validator for every source.** `validateMealPlan` re-derives nutrients from the library
   and checks safety (errors: block saving) and fit (warnings: shown). Plans are re-validated on
   every read against the current profile, so a new allergy surfaces at once. A generated plan
   with a safety error is never shown: the server logs it and answers 503.
3. **Safety vs preference.** Diet, allergens, Jain, restrictions and pregnancy flags are hard
   filters everywhere (planner, swaps, portion edits, search `safeForUser`). Cuisine, budget and
   dislikes only rank and may be relaxed, with a planner note.
4. **Recipe nutrition is computed from ingredients**, on import, from raw grams and the cooked
   yield; diet type, Jain, allergens and flags derive from the ingredients. Nobody types a
   recipe's kcal, so a corrected ingredient corrects every recipe.
5. **Uncertainty is part of the data.** Each food has an uncertainty by quality grade; recipes
   combine theirs in quadrature plus cooking variation; day totals carry a range. The app shows
   "≈ value ± %", never a bare precise number.
6. **The server computes logged nutrients.** Clients send item, serving and quantity; the server
   computes and snapshots the nutrients. Quick adds are bounded and checked against Atwater.
7. **Offline sync as in ADR 0006**: ULID client ids, Idempotency-Key, payload hash, the later
   `clientUpdatedAt` wins, tombstones for deletes, per-entry results.
8. **Display rules are applied by the server.** Screening tags (`hide_calorie_numbers`,
   `fluid_guidance_from_doctor`) null out the affected fields in every response, so no client can
   forget them.
9. **One active plan per user** (partial unique index); creation runs in a transaction that
   archives the old plan and reuses a plan a concurrent request already built for the same week.

## Consequences

- Plans are reproducible and explainable; the AI phase only needs to propose items, which go
  through the same validator.
- Content quality bounds plan quality: approximations are listed for dietitian review in
  `docs/nutrition.md`, and the content check runs in CI.
- Changing the planner can change plans for a week already in progress; plans are stored, so
  existing plans don't change until regenerated.
