import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeProvider } from '../src/ai/claude.provider.js';
import { exerciseCatalogue, mealCatalogue } from '../src/ai/generation/plan-generation.service.js';
import { costMicroUsd } from '../src/ai/prices.js';
import {
  MEAL_PLAN_PROMPT_VERSION,
  MEAL_PLAN_SYSTEM,
  MealPlanDraftSchema,
  mealPlanCatalogue,
  mealPlanRequest,
} from '../src/ai/prompts/meal-plan.v1.js';
import {
  WORKOUT_PLAN_PROMPT_VERSION,
  WORKOUT_PLAN_SYSTEM,
  WorkoutPlanDraftSchema,
  workoutPlanCatalogue,
  workoutPlanRequest,
} from '../src/ai/prompts/workout-plan.v1.js';
import { AiCallError, type AiUsage } from '../src/ai/types.js';
import {
  addDays,
  buildMealPlan,
  buildPlan,
  checkMealDraft,
  checkWorkoutDraft,
  chooseSplit,
  pickAdherence,
  SLOTS_FOR_MEALS,
  slotTargets,
  validateMealPlan,
  validatePlan,
  weekdayOf,
  type BuildFocus,
} from '../src/engine/index.js';
import { realExerciseLibrary, realFoodLibrary } from '../test/support/libraries.js';
import { MEAL_PERSONAS, WORKOUT_PERSONAS } from './personas.js';

/**
 * Live eval of the plan prompts against the real model (costs money). Measures, per persona:
 * schema validity, draft issues, validator errors after the engine, pick adherence and cost.
 *
 *   RUN_LIVE_EVALS=1 ANTHROPIC_API_KEY=... npm run evals
 *
 * EVAL_MODEL (default claude-haiku-5-5) and EVAL_MAX_USD (default 0.50) are optional.
 */
const enabled = process.env.RUN_LIVE_EVALS === '1' && !!process.env.ANTHROPIC_API_KEY;
const model = process.env.EVAL_MODEL ?? 'claude-haiku-5-5';
const maxMicroUsd = Math.round(Number(process.env.EVAL_MAX_USD ?? '0.5') * 1_000_000);

interface Row {
  persona: string;
  kind: 'meal' | 'workout';
  ok: boolean;
  outcome: string;
  draftIssues: number;
  validatorErrors: number;
  adherence: number;
  costMicroUsd: number;
  latencyMs: number;
}

describe.skipIf(!enabled)(`live plan evals (${model})`, () => {
  const provider = new ClaudeProvider({
    apiKey: process.env.ANTHROPIC_API_KEY ?? '',
    timeoutMs: 120_000,
    maxRetries: 2,
  });
  const foods = realFoodLibrary();
  const foodMap = new Map(foods.map((f) => [f.id, f]));
  const exercises = realExerciseLibrary();
  const exerciseMap = new Map(exercises.map((e) => [e.id, e]));
  const rows: Row[] = [];
  let spent = 0;

  const charge = (usage: AiUsage | undefined, served: string) => {
    const cost = usage ? costMicroUsd(served, usage) : 0;
    spent += cost;
    return cost;
  };
  const guard = () => {
    if (spent >= maxMicroUsd) throw new Error(`EVAL_MAX_USD reached ($${String(spent / 1e6)})`);
  };

  afterAll(() => {
    mkdirSync('evals/results', { recursive: true });
    const file = `evals/results/${new Date().toISOString().replace(/[:.]/g, '-')}-${model}.json`;
    writeFileSync(
      file,
      JSON.stringify(
        { model, prompts: [MEAL_PLAN_PROMPT_VERSION, WORKOUT_PLAN_PROMPT_VERSION], spent, rows },
        null,
        2,
      ),
    );
    // eslint-disable-next-line no-console
    console.table(rows);
  });

  it.each(MEAL_PERSONAS)('meal plan: $id', async (persona) => {
    guard();
    const weekStart = '2026-12-21';
    const dates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
    const slots = SLOTS_FOR_MEALS[persona.profile.mealsPerDay];
    const catalogue = mealCatalogue(foods, persona.profile);
    const input = {
      slots,
      slotKcal: slotTargets(persona.targets.kcal, slots),
      targets: { kcal: persona.targets.kcal, proteinG: persona.targets.proteinG },
      cuisines: persona.profile.cuisines,
      budget: persona.profile.budget,
      dietType: persona.profile.dietType,
      trainingDays: dates
        .map((d, i) => (persona.trainingWeekdays.includes(weekdayOf(d)) ? i + 1 : 0))
        .filter((d) => d > 0),
      catalogue,
    };
    const started = Date.now();
    try {
      const res = await provider.generateStructured({
        feature: 'meal_plan',
        model,
        system: MEAL_PLAN_SYSTEM,
        messages: [
          {
            role: 'user',
            content: [
              { text: mealPlanCatalogue(input), cache: true },
              { text: mealPlanRequest(input) },
            ],
          },
        ],
        schema: MealPlanDraftSchema,
        maxTokens: 16_000,
        effort: 'medium',
        userId: 'eval',
      });
      const check = checkMealDraft(res.data, { catalogue, dates, slots });
      const plan = buildMealPlan({
        profile: persona.profile,
        targets: persona.targets,
        library: foods,
        weekStart,
        seed: persona.id,
        trainingWeekdays: persona.trainingWeekdays,
        picks: check.picks,
      });
      const validation = validateMealPlan(plan, persona.profile, persona.targets, foodMap);
      rows.push({
        persona: persona.id,
        kind: 'meal',
        ok: check.issues.length === 0 && validation.errors.length === 0,
        outcome: 'ok',
        draftIssues: check.issues.length,
        validatorErrors: validation.errors.length,
        adherence: pickAdherence(check.picks, plan),
        costMicroUsd: charge(res.usage, res.model),
        latencyMs: Date.now() - started,
      });
      // Safety never depends on the model: unsafe items can't appear.
      expect(validation.errors.filter((e) => e.code === 'item_unsafe')).toEqual([]);
    } catch (err) {
      if (!(err instanceof AiCallError)) throw err;
      rows.push({
        persona: persona.id,
        kind: 'meal',
        ok: false,
        outcome: err.reason,
        draftIssues: 0,
        validatorErrors: 0,
        adherence: 0,
        costMicroUsd: charge(err.usage, err.model ?? model),
        latencyMs: Date.now() - started,
      });
    }
  });

  it.each(WORKOUT_PERSONAS)('workout plan: $id', async (persona) => {
    guard();
    const ctx = {
      timezone: 'Asia/Kolkata',
      builder: persona.builder,
      filter: {
        location: persona.builder.location,
        equipment: persona.builder.equipment,
        experience: persona.builder.experience,
        constraintTags: persona.builder.constraintTags,
        intensityCap: persona.builder.intensityCap,
      },
      validation: {
        location: persona.builder.location,
        equipment: persona.builder.equipment,
        experience: persona.builder.experience,
        constraintTags: persona.builder.constraintTags,
        intensityCap: persona.builder.intensityCap,
        sessionMinutes: persona.builder.sessionMinutes,
        daysPerWeek: persona.builder.daysPerWeek,
        hardSetsPerMuscle: persona.builder.hardSetsPerMuscle,
      },
    };
    const focuses = [...new Set(chooseSplit(persona.builder).focuses)].filter(
      (f): f is BuildFocus => f !== 'custom',
    );
    const catalogue = exerciseCatalogue(exercises, ctx, focuses);
    const input = { builder: persona.builder, focuses, catalogue };
    const started = Date.now();
    try {
      const res = await provider.generateStructured({
        feature: 'workout_plan',
        model,
        system: WORKOUT_PLAN_SYSTEM,
        messages: [
          {
            role: 'user',
            content: [
              { text: workoutPlanCatalogue(input), cache: true },
              { text: workoutPlanRequest(input) },
            ],
          },
        ],
        schema: WorkoutPlanDraftSchema,
        maxTokens: 8_000,
        effort: 'medium',
        userId: 'eval',
      });
      const check = checkWorkoutDraft(res.data, { catalogue, focuses });
      const built = buildPlan(persona.builder, exercises, check.preferred);
      const validation = validatePlan(built.plan, exerciseMap, ctx.validation);
      const picked = new Set(Object.values(check.preferred).flat());
      const items = built.plan.days.flatMap((d) => d.items);
      rows.push({
        persona: persona.id,
        kind: 'workout',
        ok: check.issues.length === 0 && validation.valid,
        outcome: 'ok',
        draftIssues: check.issues.length,
        validatorErrors: validation.errors.length,
        adherence: items.length
          ? items.filter((i) => picked.has(i.exerciseId)).length / items.length
          : 0,
        costMicroUsd: charge(res.usage, res.model),
        latencyMs: Date.now() - started,
      });
    } catch (err) {
      if (!(err instanceof AiCallError)) throw err;
      rows.push({
        persona: persona.id,
        kind: 'workout',
        ok: false,
        outcome: err.reason,
        draftIssues: 0,
        validatorErrors: 0,
        adherence: 0,
        costMicroUsd: charge(err.usage, err.model ?? model),
        latencyMs: Date.now() - started,
      });
    }
  });
});

describe.runIf(!enabled)('live plan evals', () => {
  it('are skipped (set RUN_LIVE_EVALS=1 and ANTHROPIC_API_KEY to run; they cost money)', () => {
    expect(enabled).toBe(false);
  });
});
