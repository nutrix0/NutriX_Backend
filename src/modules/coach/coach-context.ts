import { AppError } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import { addDays, localDateIn, weekdayOf } from '../../engine/index.js';
import type { FoodLogService } from '../nutrition/food-log.service.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { TargetsService } from '../targets/targets.service.js';
import type { TrainingContextService } from '../workouts/training-context.js';
import type { WorkoutScheduleService } from '../workouts/workout-schedule.service.js';
import type { WorkoutSessionService } from '../workouts/workout-session.service.js';

export interface CoachContextDeps {
  profiles: ProfileService;
  targets: TargetsService;
  training: TrainingContextService;
  workoutSchedule: WorkoutScheduleService;
  workoutSessions: WorkoutSessionService;
  foodLogs: FoodLogService;
  now?: () => Date;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A missing plan or unfinished onboarding leaves a line out; real failures still throw. */
async function optional<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof AppError && err.status < 500) return null;
    throw err;
  }
}

/**
 * The per-turn user summary sent after the cached system prompt: goal, targets, today's
 * workout and food, recent adherence and consented memories. Never the name, email, date of
 * birth or any id that identifies the person.
 */
export async function buildCoachContext(
  deps: CoachContextDeps,
  userId: string,
  locale: Locale,
  memories: readonly string[],
): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const timezone = await deps.training.timezoneOf(userId);
  const today = localDateIn(timezone, now);
  const [profile, targets, workout, food, week, history] = await Promise.all([
    optional(deps.profiles.context(userId)),
    optional(deps.targets.current(userId, locale)),
    optional(deps.workoutSchedule.today(userId, locale)),
    optional(deps.foodLogs.day(userId, today, locale)),
    optional(deps.workoutSessions.weeklyVolume(userId, 1)),
    optional(deps.foodLogs.history(userId, addDays(today, -6), today)),
  ]);

  const lines: string[] = [
    `App language: ${locale === 'hi' ? 'Hindi' : 'English'}`,
    `Today: ${today} (${WEEKDAYS[weekdayOf(today)] ?? ''}), time zone ${timezone}`,
  ];
  const sections = profile?.sections;
  if (!profile?.onboardingCompleted) lines.push('Onboarding: not finished yet');

  const goal = sections?.goal as { goal?: string; targetWeightKg?: number } | undefined;
  if (goal?.goal) {
    lines.push(
      `Goal: ${goal.goal}${goal.targetWeightKg ? `; target weight ${String(goal.targetWeightKg)} kg` : ''}${
        targets?.goalEstimate ? `; estimate about ${String(targets.goalEstimate.weeks)} weeks` : ''
      }`,
    );
  }
  const activity = sections?.activity as
    { activityLevel?: string; experience?: string } | undefined;
  if (activity?.activityLevel) {
    lines.push(
      `Activity: ${activity.activityLevel}; training experience ${activity.experience ?? 'unknown'}`,
    );
  }
  const setup = sections?.workout as
    | { location?: string; daysPerWeek?: number; sessionMinutes?: number; equipment?: string[] }
    | undefined;
  if (setup?.location) {
    lines.push(
      `Training setup: ${setup.location}, ${String(setup.daysPerWeek ?? '?')} days a week, ${String(setup.sessionMinutes ?? '?')} min${
        setup.equipment?.length ? `; equipment ${setup.equipment.join(', ')}` : ''
      }`,
    );
  }
  const diet = sections?.diet as { type?: string; mealsPerDay?: number } | undefined;
  if (diet?.type) lines.push(`Diet: ${diet.type}, ${String(diet.mealsPerDay ?? '?')} meals a day`);

  const showKcal = targets?.display.showCalorieNumbers ?? true;
  if (targets) {
    lines.push(
      `Daily targets: ${showKcal ? `${String(targets.energy.calories)} kcal, ` : ''}protein ${String(
        targets.macros.proteinG,
      )} g, water ${String(targets.waterMl)} ml; ${String(targets.training.sessionsPerWeek)} workouts a week`,
    );
    if (!showKcal) {
      lines.push('Calorie numbers are hidden for this user: never mention calories or deficits.');
    }
    if (targets.safety.requiresClearance) {
      lines.push(
        'Medical clearance is pending: keep exercise light and suggest seeing a doctor first.',
      );
    }
  }

  if (workout) {
    const done = workout.sessions.some((s) => s.status === 'completed');
    lines.push(
      workout.day
        ? `Today's workout: ${workout.day.title} (${String(workout.day.items.length)} exercises, about ${String(
            workout.day.estimatedMinutes,
          )} min), ${done ? 'done' : 'not done yet'}`
        : `Today: rest day${workout.nextWorkout ? `; next workout ${workout.nextWorkout.date} (${workout.nextWorkout.title})` : ''}`,
    );
  } else {
    lines.push('Workout plan: none active');
  }

  if (food) {
    const logged = food.meals.filter((m) => m.entries.length).map((m) => m.slot);
    lines.push(
      `Food today: protein ${String(Math.round(food.totals.proteinG))} g so far${
        showKcal && food.totals.kcal !== null
          ? `, ${String(Math.round(food.totals.kcal))} kcal`
          : ''
      }; meals logged: ${logged.length ? logged.join(', ') : 'none'}; water ${String(food.water.ml)} ml`,
    );
    const planned = food.planned?.meals.map((m) => m.name).join(', ');
    if (planned) lines.push(`Planned meals today: ${planned}`);
  }

  const thisWeek = week?.weeks.at(-1);
  if (thisWeek || history) {
    lines.push(
      `Adherence: ${String(thisWeek?.sessions ?? 0)} workouts completed this week${
        targets ? ` (plan: ${String(targets.training.sessionsPerWeek)})` : ''
      }; food logged on ${String(history?.days.filter((d) => d.entries > 0).length ?? 0)} of the last 7 days`,
    );
  }

  const parts = ['<user_context>', ...lines, '</user_context>'];
  if (memories.length) parts.push('<memories>', ...memories.map((m) => `- ${m}`), '</memories>');
  return parts.join('\n');
}
