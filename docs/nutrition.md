# Nutrition: food library, meal plans and food logging

Phase 5. The engine (`src/engine/nutrition/`) is pure: no database, clock or randomness. The module
(`src/modules/nutrition/`) wires it to MongoDB and HTTP, the same way the workouts module does.
Design decisions: [ADR 0007](adr/0007-deterministic-meal-plans-and-food-logging.md).

## Content

| File                        | What                                                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content/food-sources.json` | Source rows taken from USDA FoodData Central (SR Legacy), with the FDC id per food                                                                               |
| `content/foods.json`        | 252 foods: en/hi names, Hinglish aliases, servings (katori, piece, cup, 100 g), per-100 g nutrients, diet type, Jain, allergens, flags, cost tier, quality grade |
| `content/recipes.json`      | 187 Indian recipes: ingredients (raw grams), cooked yield, servings, steps (en/hi), cuisines, meal slots, role                                                   |

- **Recipe nutrition is computed**, never typed in: the ingredients' nutrients are summed and divided
  by the cooked yield. Diet type is the least permissive ingredient's, Jain only if every
  ingredient is, allergens and flags are the union (`computeRecipe`).
- **Uncertainty**: food grade A = ±8 %, B = ±12 %, C (estimated) = ±25 %. A recipe combines its
  ingredients' uncertainty in quadrature, plus 10 % for cooking and portion variation. Quick adds
  are ±25 %. Day totals are shown as "≈ 1,840 kcal ± 9 %".
- `npm run content:nutrition:check` validates both files: schema, Atwater consistency (energy vs
  macros), diet/category consistency, grade vs uncertainty, recipe ingredient references.
- `npm run content:nutrition` imports into the `.env` database: foods by slug, then recipes with
  ingredient slugs resolved to ids and nutrition computed. Flags: `--check` (validate only),
  `--retire-missing` (soft-delete items no longer in the files), `--reviewed-by <name>`.
  Re-running is safe: unchanged items report as unchanged.
- `npm run content:foods:build` regenerates `foods.json` from the source rows (`scripts/build-foods.ts`).

### Attribution

Nutrient values for grade A/B foods come from the **USDA FoodData Central SR Legacy** dataset
(U.S. Department of Agriculture, Agricultural Research Service, 2018), released into the public
domain under CC0 1.0. Indian foods without a USDA match are estimated (grade C) until IFCT 2017
values are licensed.

### For registered-dietitian review

Before launch, a registered dietitian must review the content. Known approximations:

- Raw banana is mapped to USDA plantain (raw banana sabzi comes to 315 kcal per katori).
- Moong sprouts are mapped to USDA bean sprouts (30 kcal/100 g; sprouts chaat 38 kcal).
- Kala chana and chana dal use kabuli chana data.
- Oats are tagged `gluten` (cross-contamination); mustard greens and mustard oil carry the
  `mustard` allergen.
- Jain exclusions: brinjal, cauliflower, cabbage, sprouts, figs, yeast and vinegar are not Jain.
- Seer fish is flagged `high_mercury` (excluded in pregnancy).
- Estimated (grade C): poha, ragi flour, bajra flour, paneer, makhana.
- Missing (need IFCT): amla, methi leaves, khoa, hing, horse gram, curry leaves, parwal, ivy gourd,
  snake gourd.

## Who sees what

`DietContextService` builds the user's diet profile from onboarding (diet type, Jain, allergies,
restrictions, cuisines, budget, meals per day) plus the health screening constraint tags, and the
nutrition targets from `targets.refresh` (Phase 3). Endpoints that need it answer
`409 ONBOARDING_INCOMPLETE` before onboarding.

Display rules from screening, applied by the server (the app just renders `null`):

| Screening tag                | Effect                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `hide_calorie_numbers`       | Every `kcal` is `null` (plans, logs, search, progress); portions still shown     |
| `fluid_guidance_from_doctor` | Water target is `null`; water logging still works                                |
| `pregnancy_safe_only`        | Items flagged raw/undercooked, high-mercury, alcohol or unpasteurised are unsafe |

## Eligibility

`itemIssues(item, profile)` returns **safety** issues (never served or swapped in): diet above the
user's (vegan < vegetarian < eggetarian < non-vegetarian), allergen, not Jain, restriction
(no onion/garlic, gluten-free, lactose-free, low salt, diabetic-friendly…), pregnancy flag, alcohol.
**Preferences** (cuisine, budget, dislikes) only rank items and are relaxed with a planner note when
the library can't fill a slot otherwise.

## Meal plans

- One plan per week (Monday to Sunday in the user's time zone). `GET /v1/meal-plans/current`
  builds it on first use each week; onboarding completion builds the first one (a failure there is
  logged, never blocks onboarding).
- `buildMealPlan` is deterministic for (profile, targets, library, week, seed). The seed is
  `userId:weekStart`, so the same week reproduces; `POST /v1/meal-plans/regenerate` adds a counter
  for different dishes. Training days (from the active workout plan) get a little more energy and
  protein.
- Per slot it picks a main + staple, a complete dish, or a snack/drink, scales portions in half
  steps to the slot's share of the day, adds protein when the day is short, adds sides when portions
  alone can't reach the target, then balances the day within ±5 % where possible.
- Every plan is validated on save and on every read against the current profile
  (`validateMealPlan`). Errors (unsafe item, unknown item/serving, bad quantity, empty slot,
  too many items, day below the safe floor) block saving; warnings (energy off target, protein or
  fibre low, sodium high, disliked item, repeats, over budget) are shown. If a generated plan has a
  safety error the server logs it and answers 503 rather than show it.
- `stale: true` means targets changed after the plan was built; the app offers "regenerate".
- **Edits** need `If-Match` with the plan's ETag (`"v{version}"`): 428 without, 412 if stale, 409
  for an archived plan. Swaps must pick one of the `alternatives` (similar energy ±10 % and
  protein, same slot, safe); anything else is `422 MEAL_PLAN_INVALID`. Portion changes are
  validated the same way.
- **Shopping list**: raw ingredient grams for the week or a date range, grouped by category.

## Food logging

- Entries are created offline with a ULID `clientId`; `POST /v1/nutrition/sync` (Idempotency-Key)
  upserts food and water entries. Same payload → `unchanged`; newer `clientUpdatedAt` → `updated`;
  older → `stale` (the stored entry is returned); bad entries are `rejected` with field errors
  without failing the batch; `deleted: true` is a tombstone.
- **The server computes nutrients** for library items from `itemId + servingKey + quantity`; values
  the client sends are ignored. Quick adds (`kind: custom`) carry their own nutrients per quantity:
  at most 3,000 kcal per entry, and energy must match protein/carbs/fat (Atwater) within 25 %.
- An entry's nutrients are a snapshot: later content corrections don't rewrite history.
- The device's `localDate` is kept if within a day of the server's date for `loggedAt` in the
  user's time zone; otherwise the server's wins. Entries up to 730 days old and 36 h ahead are
  accepted.
- `POST /v1/nutrition/log-planned-meal` logs every item of a planned meal; item ids are derived
  from the one meal ULID, so repeats are `unchanged`.
- `GET /v1/nutrition/day` returns entries by meal, totals ± uncertainty, the kcal range, progress
  against targets, water vs target and the planned meals with `logged` flags.
- `GET /v1/nutrition/recent` (most logged in 60 days) and `GET /v1/nutrition/history` (daily totals,
  at most 92 days) feed quick logging and charts.

## Quality gates

- Synthetic library: every diet × allergen (+none) × Jain × restriction (+none) × 3–6 meals ×
  1,400/2,000/2,800 kcal (9,504 plans) is valid, safe and within ±15 % kcal.
- **Real content (mandatory in CI)**: the same 9,504 combinations on `content/` — no unsafe item, no
  validation error, no unfilled slot, every day within ±15 % of the target. There are currently no
  known gaps; `KNOWN_GAPS` in `test/unit/nutrition-engine.test.ts` must list any future one
  exactly (and the gap must be documented here).
- 300 random multi-constraint profiles (pregnancy included) on real content never get an unsafe item.
- Integration tests cover the API end to end on an in-memory replica set, including migration
  parity, concurrent plan creation and the hidden-calorie display rules.
