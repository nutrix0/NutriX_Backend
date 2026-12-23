import type { IntensityCap } from '../targets.js';
import type { ConstraintTag, Experience } from '../vocab.js';
import { practicalIssues, safetyIssues, type ExerciseInfo } from './exercise.js';
import { dayMinutes, RPE_CAP, weeklyMuscleSets, type PlanBody } from './plan.js';
import type { Equipment, Muscle, WorkoutLocation } from './vocab.js';

export const VALIDATOR_VERSION = '1.0.0';

/** Absolute ceilings, whatever the user asks for. */
export const PLAN_LIMITS = {
  maxDays: 7,
  maxItemsPerDay: 15,
  maxSetsPerItem: 10,
  maxDayMinutes: 180,
  /** Weekly hard sets for one muscle above which a plan is refused. */
  maxWeeklySetsPerMuscle: 40,
} as const;

export const PLAN_ISSUE_CODES = [
  // Errors: the plan cannot be saved.
  'exercise_unknown',
  'exercise_contraindicated',
  'impact_above_cap',
  'rpe_above_cap',
  'target_missing',
  'rep_range_invalid',
  'duration_range_invalid',
  'day_empty',
  'duplicate_day_index',
  'schedule_empty',
  'schedule_duplicate_weekday',
  'schedule_unknown_day',
  'day_too_long',
  'volume_above_safe_max',
  // Warnings: saved, but shown to the user.
  'equipment_missing',
  'location_mismatch',
  'difficulty_above_level',
  'session_over_time',
  'volume_below_target',
  'volume_above_target',
  'same_muscles_consecutive_days',
  'schedule_differs_from_profile',
  'day_not_scheduled',
] as const;
export type PlanIssueCode = (typeof PLAN_ISSUE_CODES)[number];

export interface PlanIssue {
  code: PlanIssueCode;
  /** Location in the plan, e.g. `days.0.items.2`. */
  path: string;
  params?: Record<string, string | number | readonly string[]>;
}

export interface ValidationContext {
  location: WorkoutLocation;
  equipment: readonly Equipment[];
  experience: Experience;
  constraintTags: readonly ConstraintTag[];
  intensityCap: IntensityCap;
  sessionMinutes: number;
  daysPerWeek: number;
  hardSetsPerMuscle: { min: number; max: number };
}

export interface PlanValidation {
  validatorVersion: string;
  valid: boolean;
  errors: PlanIssue[];
  warnings: PlanIssue[];
  weeklyMuscleSets: Partial<Record<Muscle, number>>;
}

/** Major muscles whose weekly volume is checked against the target range. */
const VOLUME_CHECKED: readonly Muscle[] = [
  'chest',
  'lats',
  'upper_back',
  'quads',
  'hamstrings',
  'glutes',
];

/**
 * Validates a plan against safety rules (errors) and practical fit (warnings). The same
 * rules apply to template plans, custom plans and (later) AI plans.
 */
export function validatePlan(
  plan: Pick<PlanBody, 'days' | 'schedule'>,
  library: ReadonlyMap<string, ExerciseInfo>,
  ctx: ValidationContext,
): PlanValidation {
  const errors: PlanIssue[] = [];
  const warnings: PlanIssue[] = [];
  const rpeCap = RPE_CAP[ctx.intensityCap];

  const seenDays = new Set<number>();
  plan.days.forEach((day, d) => {
    const dayPath = `days.${d}`;
    if (seenDays.has(day.dayIndex)) {
      errors.push({ code: 'duplicate_day_index', path: `${dayPath}.dayIndex` });
    }
    seenDays.add(day.dayIndex);
    if (!day.items.length) errors.push({ code: 'day_empty', path: dayPath });

    day.items.forEach((item, i) => {
      const path = `${dayPath}.items.${i}`;
      const ex = library.get(item.exerciseId);
      if (!ex) {
        errors.push({ code: 'exercise_unknown', path: `${path}.exerciseId` });
        return;
      }
      for (const issue of safetyIssues(ex, ctx.constraintTags, ctx.intensityCap)) {
        if (issue.kind === 'contraindicated') {
          errors.push({
            code: 'exercise_contraindicated',
            path: `${path}.exerciseId`,
            params: { exercise: ex.slug, tags: issue.tags },
          });
        } else if (issue.kind === 'impact') {
          errors.push({
            code: 'impact_above_cap',
            path: `${path}.exerciseId`,
            params: { exercise: ex.slug, impact: issue.impact, cap: issue.cap },
          });
        }
      }
      for (const issue of practicalIssues(ex, ctx)) {
        if (issue.kind === 'equipment') {
          warnings.push({
            code: 'equipment_missing',
            path: `${path}.exerciseId`,
            params: { exercise: ex.slug, equipment: issue.missing },
          });
        } else if (issue.kind === 'location') {
          warnings.push({
            code: 'location_mismatch',
            path: `${path}.exerciseId`,
            params: { exercise: ex.slug },
          });
        } else if (issue.kind === 'difficulty') {
          warnings.push({
            code: 'difficulty_above_level',
            path: `${path}.exerciseId`,
            params: { exercise: ex.slug, difficulty: issue.difficulty, max: issue.max },
          });
        }
      }
      if (item.targetRpe !== undefined && item.targetRpe > rpeCap) {
        errors.push({
          code: 'rpe_above_cap',
          path: `${path}.targetRpe`,
          params: { max: rpeCap },
        });
      }
      const timed = ex.trackingType === 'time' || ex.trackingType === 'distance_time';
      if (timed ? !item.durationSecRange : !item.repRange) {
        errors.push({
          code: 'target_missing',
          path,
          params: { expected: timed ? 'durationSecRange' : 'repRange' },
        });
      }
      if (item.repRange && item.repRange[0] > item.repRange[1]) {
        errors.push({ code: 'rep_range_invalid', path: `${path}.repRange` });
      }
      if (item.durationSecRange && item.durationSecRange[0] > item.durationSecRange[1]) {
        errors.push({ code: 'duration_range_invalid', path: `${path}.durationSecRange` });
      }
    });

    const minutes = dayMinutes(day.items, library);
    if (minutes > PLAN_LIMITS.maxDayMinutes) {
      errors.push({
        code: 'day_too_long',
        path: dayPath,
        params: { minutes, max: PLAN_LIMITS.maxDayMinutes },
      });
    } else if (minutes > ctx.sessionMinutes * 1.25) {
      warnings.push({
        code: 'session_over_time',
        path: dayPath,
        params: { minutes, sessionMinutes: ctx.sessionMinutes },
      });
    }
  });

  // Schedule.
  if (!plan.schedule.length) errors.push({ code: 'schedule_empty', path: 'schedule' });
  const weekdays = new Set<number>();
  plan.schedule.forEach((entry, i) => {
    if (weekdays.has(entry.weekday)) {
      errors.push({ code: 'schedule_duplicate_weekday', path: `schedule.${i}.weekday` });
    }
    weekdays.add(entry.weekday);
    if (!seenDays.has(entry.dayIndex)) {
      errors.push({ code: 'schedule_unknown_day', path: `schedule.${i}.dayIndex` });
    }
  });
  plan.days.forEach((day, d) => {
    if (!plan.schedule.some((e) => e.dayIndex === day.dayIndex)) {
      warnings.push({ code: 'day_not_scheduled', path: `days.${d}` });
    }
  });
  if (plan.schedule.length && plan.schedule.length !== ctx.daysPerWeek) {
    warnings.push({
      code: 'schedule_differs_from_profile',
      path: 'schedule',
      params: { scheduled: plan.schedule.length, daysPerWeek: ctx.daysPerWeek },
    });
  }

  // Weekly volume.
  const volume = weeklyMuscleSets(plan, library);
  for (const [muscle, sets] of Object.entries(volume) as [Muscle, number][]) {
    if (muscle === 'cardio') continue;
    if (sets > PLAN_LIMITS.maxWeeklySetsPerMuscle) {
      errors.push({
        code: 'volume_above_safe_max',
        path: 'days',
        params: { muscle, sets, max: PLAN_LIMITS.maxWeeklySetsPerMuscle },
      });
    } else if (sets > ctx.hardSetsPerMuscle.max) {
      warnings.push({
        code: 'volume_above_target',
        path: 'days',
        params: { muscle, sets, max: ctx.hardSetsPerMuscle.max },
      });
    }
  }
  const trained = new Set(
    plan.days.flatMap((d) =>
      d.items.flatMap((it) => library.get(it.exerciseId)?.primaryMuscles ?? []),
    ),
  );
  for (const muscle of VOLUME_CHECKED) {
    const sets = volume[muscle] ?? 0;
    if (trained.has(muscle) && sets < ctx.hardSetsPerMuscle.min) {
      warnings.push({
        code: 'volume_below_target',
        path: 'days',
        params: { muscle, sets, min: ctx.hardSetsPerMuscle.min },
      });
    }
  }

  // Heavy work for the same major muscles on back-to-back days.
  const byWeekday = [...plan.schedule].sort((a, b) => a.weekday - b.weekday);
  for (let i = 0; i < byWeekday.length; i++) {
    const a = byWeekday[i];
    const b = byWeekday[(i + 1) % byWeekday.length];
    if (!a || !b || a === b) continue;
    if ((a.weekday + 1) % 7 !== b.weekday) continue;
    const shared = heavyMuscles(plan, a.dayIndex, library).filter((m) =>
      heavyMuscles(plan, b.dayIndex, library).includes(m),
    );
    if (shared.length) {
      warnings.push({
        code: 'same_muscles_consecutive_days',
        path: 'schedule',
        params: { weekdays: [String(a.weekday), String(b.weekday)], muscles: shared },
      });
    }
  }

  return {
    validatorVersion: VALIDATOR_VERSION,
    valid: errors.length === 0,
    errors,
    warnings,
    weeklyMuscleSets: volume,
  };
}

/** Major muscles a day trains with at least 3 hard sets of compound work. */
function heavyMuscles(
  plan: Pick<PlanBody, 'days'>,
  dayIndex: number,
  library: ReadonlyMap<string, ExerciseInfo>,
): Muscle[] {
  const day = plan.days.find((d) => d.dayIndex === dayIndex);
  const sets: Partial<Record<Muscle, number>> = {};
  for (const item of day?.items ?? []) {
    const ex = library.get(item.exerciseId);
    if (!ex || ex.mechanics !== 'compound' || !item.repRange) continue;
    for (const m of ex.primaryMuscles) sets[m] = (sets[m] ?? 0) + item.sets;
  }
  return VOLUME_CHECKED.filter((m) => (sets[m] ?? 0) >= 3);
}
