import { z } from 'zod';
import type { ChatTool } from '../../ai/types.js';
import { AppError } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import {
  addDays,
  EXERCISE_EQUIPMENT,
  localDateIn,
  MEAL_SLOTS,
  MUSCLES,
} from '../../engine/index.js';
import type { DietContextService } from '../nutrition/diet-context.js';
import type { FoodLogService } from '../nutrition/food-log.service.js';
import type { MealPlanService } from '../nutrition/meal-plan.service.js';
import type { NutritionLibrary } from '../nutrition/nutrition-library.js';
import type { TargetsService } from '../targets/targets.service.js';
import type { ExerciseLibrary } from '../workouts/exercise-library.js';
import type { TrainingContextService } from '../workouts/training-context.js';
import type { WorkoutPlanService } from '../workouts/workout-plan.service.js';
import type { WorkoutScheduleService } from '../workouts/workout-schedule.service.js';
import type { WorkoutSessionService } from '../workouts/workout-session.service.js';
import { LocalDate } from '../workouts/workout.schemas.js';
import {
  PlanChangeInput,
  ProposalRejected,
  type CoachProposalService,
  type ProposalView,
} from './coach-proposals.service.js';

/** A tool result never exceeds this many characters (arrays are trimmed to fit). */
export const TOOL_RESULT_MAX_CHARS = 6_000;
/** At most this many proposals per coach reply. */
export const MAX_PROPOSALS_PER_REPLY = 3;

const NoInput = z.object({}).strict();

export const COACH_TOOL_INPUTS = {
  get_today: NoInput,
  get_targets: NoInput,
  get_workout_plan: NoInput,
  get_meal_plan_day: z
    .object({ date: LocalDate.optional().describe('YYYY-MM-DD; default today') })
    .strict(),
  search_foods: z
    .object({
      q: z.string().min(1).max(60).describe('Dish or food name, English or Hindi'),
      slot: z.enum(MEAL_SLOTS).optional(),
      limit: z.number().int().min(1).max(8).optional(),
    })
    .strict(),
  search_exercises: z
    .object({
      q: z.string().max(60).optional(),
      muscle: z.enum(MUSCLES).optional(),
      equipment: z.enum([...EXERCISE_EQUIPMENT, 'none']).optional(),
      limit: z.number().int().min(1).max(8).optional(),
    })
    .strict(),
  get_progress: z
    .object({ weeks: z.number().int().min(1).max(8).optional().describe('Default 4') })
    .strict(),
  propose_plan_change: z
    .object({
      change: PlanChangeInput,
      reason: z.string().min(1).max(300).describe('One sentence the user sees on the card'),
    })
    .strict(),
} as const;
export type CoachToolName = keyof typeof COACH_TOOL_INPUTS;

const DESCRIPTIONS: Record<CoachToolName, string> = {
  get_today:
    "Today's date, scheduled workout (exercises with sets and reps) and whether it is done, food logged so far against the day's targets, and water.",
  get_targets:
    "The user's current daily targets from the app's engine: calories (unless hidden), protein, carbs, fat, water, training sessions and the goal estimate.",
  get_workout_plan:
    'The active workout plan: weekly schedule and each day with its exercises (itemId, exerciseId, name, sets, reps or duration, rest).',
  get_meal_plan_day:
    "One day of this week's meal plan: meals with items (index, itemId, name, portion, protein, calories unless hidden).",
  search_foods:
    'Search the food and dish library. Returns only items that suit this user (diet, allergies, restrictions).',
  search_exercises:
    'Search the exercise library. Returns only exercises that are safe for this user and fit their equipment and location.',
  get_progress:
    'Recent progress: workouts completed per week with sets per muscle, personal records, and food and water logged over the last 7 days.',
  propose_plan_change:
    "Suggest one change for the user to accept or reject: new targets (goal, target weight or activity level), a meal item swap in this week's meal plan, or an exercise swap in the active workout plan. The app validates it and shows a card; nothing changes unless the user accepts. If the app rejects it, the result explains why and may list valid options.",
};

export const COACH_TOOLS: readonly ChatTool[] = (
  Object.keys(COACH_TOOL_INPUTS) as CoachToolName[]
).map((name) => ({ name, description: DESCRIPTIONS[name], input: COACH_TOOL_INPUTS[name] }));

/** Shrinks the longest arrays until the JSON fits; marks the result as truncated. */
export function capResult(value: unknown, max = TOOL_RESULT_MAX_CHARS): string {
  let json = JSON.stringify(value);
  if (json.length <= max) return json;
  const copy = JSON.parse(json) as unknown;
  const arrays: unknown[][] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      arrays.push(node);
      node.forEach(walk);
    } else if (node && typeof node === 'object') {
      Object.values(node).forEach(walk);
    }
  };
  walk(copy);
  for (let guard = 0; guard < 500 && json.length > max; guard++) {
    const longest = arrays.reduce<unknown[] | undefined>(
      (a, b) => (b.length > (a?.length ?? 0) ? b : a),
      undefined,
    );
    if (!longest?.length) break;
    longest.length = Math.floor(longest.length / 2);
    json = JSON.stringify({ truncated: true, result: copy });
  }
  return json.length <= max ? json : JSON.stringify({ truncated: true, error: 'result too large' });
}

export interface ToolScope {
  /** Always the signed-in user; tool inputs never carry a user id. */
  userId: string;
  locale: Locale;
  conversationId: string;
  messageId: string;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
  proposal?: ProposalView;
}

export interface CoachToolDeps {
  targets: TargetsService;
  mealPlans: MealPlanService;
  foodLogs: FoodLogService;
  foods: NutritionLibrary;
  diet: DietContextService;
  workoutPlans: WorkoutPlanService;
  workoutSchedule: WorkoutScheduleService;
  workoutSessions: WorkoutSessionService;
  exercises: ExerciseLibrary;
  training: TrainingContextService;
  proposals: CoachProposalService;
  now?: () => Date;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** Runs coach tools for one user. Read-only except `propose_plan_change` (pending proposals). */
export class CoachToolRunner {
  private proposalCount = 0;

  constructor(
    private readonly deps: CoachToolDeps,
    private readonly scope: ToolScope,
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  async run(name: string, rawInput: unknown): Promise<ToolOutcome> {
    if (!(name in COACH_TOOL_INPUTS)) {
      return { content: JSON.stringify({ error: `unknown tool ${name}` }), isError: true };
    }
    const tool = name as CoachToolName;
    // Inputs can arrive truncated or malformed (eager streaming): validate before running.
    const parsed = COACH_TOOL_INPUTS[tool].safeParse(rawInput ?? {});
    if (!parsed.success) {
      return {
        content: JSON.stringify({
          error: 'INVALID_INPUT',
          issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`),
        }),
        isError: true,
      };
    }
    try {
      if (tool === 'propose_plan_change') {
        return await this.propose(
          parsed.data as z.infer<(typeof COACH_TOOL_INPUTS)['propose_plan_change']>,
        );
      }
      const result = await this.read(tool, parsed.data);
      return { content: capResult(result), isError: false };
    } catch (err) {
      if (err instanceof ProposalRejected) {
        return {
          content: capResult({ error: err.message, ...(err.hint ?? {}) }),
          isError: true,
        };
      }
      if (err instanceof AppError && err.status < 500) {
        return {
          content: JSON.stringify({ error: err.code, detail: err.detail ?? err.message }),
          isError: true,
        };
      }
      throw err;
    }
  }

  private async propose(input: z.infer<(typeof COACH_TOOL_INPUTS)['propose_plan_change']>) {
    if (this.proposalCount >= MAX_PROPOSALS_PER_REPLY) {
      return {
        content: JSON.stringify({
          error: `At most ${String(MAX_PROPOSALS_PER_REPLY)} suggestions per reply.`,
        }),
        isError: true,
      };
    }
    const { userId, locale, conversationId, messageId } = this.scope;
    const proposal = await this.deps.proposals.propose(
      userId,
      { conversationId, messageId },
      input.change,
      input.reason,
      locale,
    );
    this.proposalCount += 1;
    return {
      content: capResult({
        proposalId: proposal.id,
        status: 'pending',
        note: 'Shown to the user as a card to accept or reject. Nothing has changed yet.',
        preview: proposal.preview,
      }),
      isError: false,
      proposal,
    };
  }

  private async read(
    tool: Exclude<CoachToolName, 'propose_plan_change'>,
    input: Record<string, unknown>,
  ) {
    const { userId, locale } = this.scope;
    switch (tool) {
      case 'get_today':
        return this.today();
      case 'get_targets': {
        const t = await this.deps.targets.current(userId, locale);
        const show = t.display.showCalorieNumbers;
        return {
          goal: t.inputs.goal,
          targetWeightKg: t.inputs.targetWeightKg ?? null,
          calorieNumbersHidden: !show,
          calories: show ? t.energy.calories : null,
          proteinG: t.macros.proteinG,
          carbsG: t.macros.carbsG,
          fatG: t.macros.fatG,
          fibreG: t.macros.fibreG,
          waterMl: t.waterMl,
          weeklyWeightChangeKg: t.energy.weeklyWeightChangeKg,
          training: {
            sessionsPerWeek: t.training.sessionsPerWeek,
            sessionMinutes: t.training.sessionMinutes,
            intensityCap: t.training.intensityCap,
          },
          goalEstimate: t.goalEstimate,
          medicalClearancePending: t.safety.requiresClearance,
        };
      }
      case 'get_workout_plan': {
        const plan = await this.deps.workoutPlans.active(userId, locale);
        return {
          planId: plan.id,
          name: plan.name,
          goal: plan.goal,
          split: plan.split,
          schedule: plan.schedule,
          days: plan.days.map((d) => ({
            dayIndex: d.dayIndex,
            title: d.title,
            focus: d.focus,
            estimatedMinutes: d.estimatedMinutes,
            items: d.items.map((it) => ({
              itemId: it.itemId,
              exerciseId: it.exerciseId,
              name: it.exercise?.name ?? null,
              sets: it.sets,
              repRange: it.repRange,
              durationSecRange: it.durationSecRange,
              restSec: it.restSec,
            })),
          })),
        };
      }
      case 'get_meal_plan_day': {
        const plan = await this.deps.mealPlans.current(userId, locale);
        const date =
          (input.date as string | undefined) ??
          localDateIn(await this.deps.diet.timezoneOf(userId), this.now());
        const day = plan.days.find((d) => d.localDate === date);
        if (!day) {
          return {
            error: `${date} is not in this week's plan`,
            planDates: plan.days.map((d) => d.localDate),
          };
        }
        return {
          planId: plan.id,
          date: day.localDate,
          training: day.training,
          calorieNumbersHidden: !plan.display.showCalorieNumbers,
          totals: { kcal: day.totals.kcal, proteinG: round(day.totals.proteinG) },
          meals: day.meals.map((m) => ({
            slot: m.slot,
            name: m.name,
            items: m.items.map((it) => ({
              index: it.index,
              itemId: it.itemId,
              name: it.name,
              portion: it.servingLabel ? `${String(it.quantity)} × ${it.servingLabel}` : null,
              grams: it.grams,
              kcal: it.nutrients.kcal,
              proteinG: round(it.nutrients.proteinG),
            })),
          })),
        };
      }
      case 'search_foods': {
        const ctx = await this.deps.diet.forUser(userId);
        const found = await this.deps.foods.search(
          {
            q: input.q as string,
            slot: input.slot as (typeof MEAL_SLOTS)[number] | undefined,
            suitableOnly: true,
            limit: (input.limit as number | undefined) ?? 6,
          },
          ctx.profile,
          locale,
          ctx.display,
        );
        return {
          items: found.items.map((it) => ({
            itemId: it.id,
            kind: it.kind,
            name: it.name,
            per: it.serving.label,
            kcal: it.perServing.kcal,
            proteinG: round(it.perServing.proteinG),
          })),
        };
      }
      case 'search_exercises': {
        const ctx = await this.deps.training.forUser(userId);
        const found = await this.deps.exercises.search(
          {
            q: input.q as string | undefined,
            muscle: input.muscle as (typeof MUSCLES)[number] | undefined,
            equipment: input.equipment as (typeof EXERCISE_EQUIPMENT)[number] | 'none' | undefined,
            suitableOnly: true,
            limit: (input.limit as number | undefined) ?? 6,
          },
          ctx.filter,
          locale,
        );
        return {
          items: found.items.map((e) => ({
            exerciseId: e.id,
            name: e.name,
            pattern: e.movementPattern,
            primaryMuscles: e.primaryMuscles,
            equipment: e.equipment,
            difficulty: e.difficulty,
          })),
          total: found.total,
        };
      }
      case 'get_progress':
        return this.progress((input.weeks as number | undefined) ?? 4);
    }
  }

  private async today() {
    const { userId, locale } = this.scope;
    const [workout, food] = await Promise.all([
      this.deps.workoutSchedule.today(userId, locale).catch(ignoreClientError),
      this.deps.foodLogs.day(userId, undefined, locale).catch(ignoreClientError),
    ]);
    return {
      date: food?.localDate ?? workout?.date ?? null,
      workout: workout
        ? {
            scheduled: workout.scheduled,
            title: workout.day?.title ?? null,
            estimatedMinutes: workout.day?.estimatedMinutes ?? null,
            exercises:
              workout.day?.items.map((it) => ({
                itemId: it.itemId,
                name: it.exercise?.name ?? null,
                sets: it.sets,
                repRange: it.repRange,
                durationSecRange: it.durationSecRange,
                nextTarget: it.suggestion
                  ? {
                      kind: it.suggestion.kind,
                      sets: it.suggestion.sets,
                      weightKg: it.suggestion.weightKg ?? null,
                      reps: it.suggestion.reps ?? null,
                    }
                  : null,
              })) ?? [],
            done: workout.sessions.some((s) => s.status === 'completed'),
            nextWorkout: workout.nextWorkout,
          }
        : null,
      food: food
        ? {
            calorieNumbersHidden: !food.display.showCalorieNumbers,
            eaten: { kcal: food.totals.kcal, proteinG: round(food.totals.proteinG) },
            progress: food.progress,
            mealsLogged: food.meals.filter((m) => m.entries.length).map((m) => m.slot),
            plannedMeals: food.planned?.meals.map((m) => ({
              slot: m.slot,
              logged: m.logged,
              items: m.items.map((it) => it.name),
            })),
          }
        : null,
      water: food ? { ml: food.water.ml, targetMl: food.water.targetMl } : null,
    };
  }

  private async progress(weeks: number) {
    const { userId, locale } = this.scope;
    const timezone = await this.deps.training.timezoneOf(userId);
    const today = localDateIn(timezone, this.now());
    const [volume, records, history] = await Promise.all([
      this.deps.workoutSessions.weeklyVolume(userId, weeks),
      this.deps.workoutSessions.personalRecords(userId, locale),
      this.deps.foodLogs.history(userId, addDays(today, -6), today),
    ]);
    return {
      workouts: {
        hardSetsTargetPerMuscle: volume.target,
        weeks: volume.weeks,
      },
      personalRecords: records.items.slice(0, 5).map((r) => ({
        exercise: r.exercise.name,
        records: r.records,
        latestAt: r.latestAt,
      })),
      last7Days: {
        daysWithFoodLogged: history.days.filter((d) => d.entries > 0).length,
        targets: history.targets,
        days: history.days.map((d) => ({
          date: d.localDate,
          entries: d.entries,
          kcal: d.totals.kcal,
          proteinG: round(d.totals.proteinG),
          waterMl: d.waterMl,
        })),
      },
    };
  }
}

/** "No plan yet" and similar are answers for the coach, not failures. */
function ignoreClientError(err: unknown): null {
  if (err instanceof AppError && err.status < 500) return null;
  throw err;
}
