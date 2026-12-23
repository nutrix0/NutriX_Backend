import { describe, expect, it } from 'vitest';
import {
  exerciseCatalogue,
  mealCatalogue,
} from '../../src/ai/generation/plan-generation.service.js';
import {
  addDays,
  buildMealPlan,
  buildPlan,
  checkMealDraft,
  checkWorkoutDraft,
  chooseSplit,
  focusPatterns,
  fitsSlot,
  isEligible,
  pickAdherence,
  pickKey,
  SLOTS_FOR_MEALS,
  validateMealPlan,
  validatePlan,
  type BuildFocus,
  type BuilderInput,
  type DietProfile,
  type LibraryItem,
  type MealDraft,
  type MealSlot,
  type NutritionTargets,
} from '../../src/engine/index.js';
import { realExerciseLibrary, realFoodLibrary } from '../support/libraries.js';

const FOODS = realFoodLibrary();
const FOOD_MAP = new Map(FOODS.map((i) => [i.id, i]));
const EXERCISES = realExerciseLibrary();

const profile: DietProfile = {
  dietType: 'vegetarian',
  jain: false,
  allergies: ['peanut'],
  restrictions: [],
  cuisines: ['north_indian'],
  budget: 'medium',
  mealsPerDay: 4,
  dislikedItemIds: [],
  constraintTags: [],
};
const targets: NutritionTargets = {
  kcal: 1_800,
  kcalRange: { min: 1_600, max: 2_000 },
  proteinG: 80,
  carbsG: 220,
  fatG: 55,
  fibreG: 25,
  waterMl: 2_500,
};
const weekStart = '2026-12-21';
const dates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
const slots = SLOTS_FOR_MEALS[4];

/** A plausible model answer built from the catalogue (what a good model would return). */
function goodDraft(catalogue: Map<string, LibraryItem>): MealDraft {
  const entries = [...catalogue];
  const recipes = (pred: (i: LibraryItem) => boolean) =>
    entries.filter(([, i]) => i.kind === 'recipe' && pred(i)).map(([c]) => c);
  const role = (r: string) => (i: LibraryItem) => i.kind === 'recipe' && i.role === r;
  const forSlot = (slot: MealSlot, r: string) => recipes((i) => role(r)(i) && fitsSlot(i, slot));
  const mains = forSlot('lunch', 'main');
  const staples = forSlot('lunch', 'staple');
  const breakfasts = recipes(
    (i) => fitsSlot(i, 'breakfast') && (role('complete')(i) || role('snack')(i)),
  );
  const snacks = forSlot('evening_snack', 'snack').filter((c) => !breakfasts.includes(c));
  return {
    days: dates.map((_, d) => ({
      day: d + 1,
      meals: [
        { slot: 'breakfast', items: [breakfasts[d % breakfasts.length]!] },
        { slot: 'lunch', items: [mains[d % mains.length]!, staples[0]!] },
        { slot: 'evening_snack', items: [snacks[d % snacks.length]!] },
        {
          slot: 'dinner',
          items: [
            mains[(d + Math.floor(mains.length / 2)) % mains.length]!,
            staples[1 % staples.length]!,
          ],
        },
      ],
    })),
  };
}

describe('meal catalogue and draft checks', () => {
  const catalogue = mealCatalogue(FOODS, profile);

  it('only lists safe, plannable, preferred items with short codes', () => {
    expect(catalogue.size).toBeGreaterThan(40);
    for (const [code, item] of catalogue) {
      expect(code).toMatch(item.kind === 'recipe' ? /^r\d+$/ : /^f\d+$/);
      expect(item.allergens).not.toContain('peanut');
      expect(['vegetarian', 'vegan']).toContain(item.dietType);
    }
  });

  it('a good draft has no issues, and the planner keeps most picks', () => {
    const draft = goodDraft(catalogue);
    const check = checkMealDraft(draft, { catalogue, dates, slots });
    expect(check.issues).toEqual([]);
    expect(check.pickCount).toBe(7 * 6);
    const plan = buildMealPlan({
      profile,
      targets,
      library: FOODS,
      weekStart,
      seed: 's',
      picks: check.picks,
    });
    expect(pickAdherence(check.picks, plan)).toBeGreaterThanOrEqual(0.9);
    // The day-1 lunch main the model chose is in the plan.
    const lunch = plan.days[0]!.meals.find((m) => m.slot === 'lunch')!;
    expect(lunch.items.map((i) => i.itemId)).toContain(
      check.picks[pickKey(dates[0]!, 'lunch')]![0],
    );
    const validation = validateMealPlan(plan, profile, targets, FOOD_MAP);
    expect(validation.errors.filter((e) => e.code === 'item_unsafe')).toEqual([]);
  });

  it('reports invented codes, wrong slots, repeats, missing days and slots', () => {
    const draft = goodDraft(catalogue);
    const breakfastOnly = [...catalogue].find(
      ([, i]) => i.kind === 'recipe' && i.mealSlots.length === 1 && i.mealSlots[0] === 'breakfast',
    )![0];
    draft.days[0]!.meals[1]!.items = ['r9999', breakfastOnly];
    draft.days[1]!.meals[3]!.items = [draft.days[0]!.meals[3]!.items[0]!]; // same dinner as day 1
    draft.days[2]!.meals.pop(); // no dinner
    draft.days.pop(); // no day 7
    draft.days[3]!.meals.push({ slot: 'bedtime', items: ['f1'] }); // not a slot for 4 meals
    const codes = checkMealDraft(draft, { catalogue, dates, slots }).issues.map((i) => i.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'item_unknown',
        'item_wrong_slot',
        'dish_on_consecutive_days',
        'slot_missing',
        'day_missing',
        'slot_invalid',
      ]),
    );
  });

  it('picks never override safety: an unsafe id is ignored by the planner', () => {
    const peanut = FOODS.find((i) => i.allergens.includes('peanut') && i.kind === 'recipe');
    expect(peanut).toBeDefined();
    const plan = buildMealPlan({
      profile,
      targets,
      library: FOODS,
      weekStart,
      seed: 's',
      picks: {
        [pickKey(dates[0]!, 'lunch')]: [peanut!.id],
        [pickKey(dates[0]!, 'evening_snack')]: [peanut!.id],
      },
    });
    const ids = plan.days.flatMap((d) => d.meals.flatMap((m) => m.items.map((i) => i.itemId)));
    expect(ids).not.toContain(peanut!.id);
  });

  it('without picks the planner is unchanged (same seed, same plan)', () => {
    const a = buildMealPlan({ profile, targets, library: FOODS, weekStart, seed: 'x' });
    const b = buildMealPlan({ profile, targets, library: FOODS, weekStart, seed: 'x', picks: {} });
    expect(b).toEqual(a);
  });
});

describe('exercise catalogue and draft checks', () => {
  const builder: BuilderInput = {
    goal: 'muscle_gain',
    experience: 'intermediate',
    location: 'gym',
    equipment: [],
    daysPerWeek: 4,
    sessionMinutes: 60,
    constraintTags: ['no_overhead'],
    intensityCap: 'high',
    hardSetsPerMuscle: { min: 10, max: 16 },
  };
  const ctx = {
    timezone: 'Asia/Kolkata',
    builder,
    filter: {
      location: builder.location,
      equipment: builder.equipment,
      experience: builder.experience,
      constraintTags: builder.constraintTags,
      intensityCap: builder.intensityCap,
    },
    validation: {
      location: builder.location,
      equipment: builder.equipment,
      experience: builder.experience,
      constraintTags: builder.constraintTags,
      intensityCap: builder.intensityCap,
      sessionMinutes: builder.sessionMinutes,
      daysPerWeek: builder.daysPerWeek,
      hardSetsPerMuscle: builder.hardSetsPerMuscle,
    },
  };
  const focuses = [...new Set(chooseSplit(builder).focuses)] as BuildFocus[];
  const catalogue = exerciseCatalogue(EXERCISES, ctx, focuses);
  const byId = new Map(EXERCISES.map((e) => [e.id, e]));

  it('lists only eligible exercises (screening contraindications removed)', () => {
    expect(focuses).toEqual(['upper', 'lower']);
    for (const ex of catalogue.values()) {
      expect(isEligible(ex, ctx.filter)).toBe(true);
      expect(ex.contraindicationTags).not.toContain('no_overhead');
    }
  });

  it('preferred exercises win their slots; prescriptions stay deterministic', () => {
    const entries = [...catalogue];
    const draft = {
      days: focuses.map((focus) => {
        const patterns = focusPatterns(focus);
        // The *last* eligible exercise of each pattern: unlikely to be the builder's own choice.
        const chosen = patterns
          .map((p) => entries.filter(([, e]) => e.movementPattern === p).at(-1)?.[0])
          .filter((c): c is string => !!c)
          .slice(0, 6);
        return { focus, exercises: chosen };
      }),
    };
    const check = checkWorkoutDraft(draft, { catalogue, focuses });
    expect(check.issues).toEqual([]);
    const plain = buildPlan(builder, EXERCISES);
    const built = buildPlan(builder, EXERCISES, check.preferred);
    expect(validatePlan(built.plan, byId, ctx.validation).valid).toBe(true);
    const upper = built.plan.days.find((d) => d.focus === 'upper')!;
    expect(upper.items[0]!.exerciseId).toBe(check.preferred.upper![0]);
    expect(built.plan.days.map((d) => d.items.map((i) => i.exerciseId))).not.toEqual(
      plain.plan.days.map((d) => d.items.map((i) => i.exerciseId)),
    );
    // Same split, schedule and set scheme shape as the template.
    expect(built.plan.schedule).toEqual(plain.plan.schedule);
    expect(built.plan.split).toBe(plain.plan.split);
  });

  it('reports unknown codes, wrong patterns, repeats and missing focuses', () => {
    const lower = [...catalogue].find(([, e]) => e.movementPattern === 'squat')![0];
    const check = checkWorkoutDraft(
      {
        days: [
          { focus: 'upper', exercises: ['e9999', lower, lower] },
          { focus: 'legs', exercises: [] },
        ],
      },
      { catalogue, focuses },
    );
    expect(check.issues.map((i) => i.code)).toEqual([
      'exercise_unknown',
      'exercise_wrong_pattern',
      'exercise_wrong_pattern',
      'too_few_exercises',
      'focus_invalid',
      'focus_missing',
    ]);
  });
});
