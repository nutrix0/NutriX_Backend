import { focusPatterns } from '../workout/builder.js';
import type { ExerciseInfo } from '../workout/exercise.js';
import type { DayFocus } from '../workout/plan.js';

/**
 * Checks a model's workout draft (exercise codes per day focus) against the eligible catalogue it
 * was given and turns the usable part into builder preferences. Sets, reps, rest, RPE and time
 * fitting stay with the deterministic builder.
 */

export interface WorkoutDraft {
  days: { focus: string; exercises: string[] }[];
}

export const WORKOUT_PICK_ISSUES = [
  'focus_missing',
  'focus_invalid',
  'exercise_unknown',
  'exercise_wrong_pattern',
  'exercise_repeated',
  'too_few_exercises',
  'too_many_exercises',
] as const;
export type WorkoutPickIssueCode = (typeof WORKOUT_PICK_ISSUES)[number];

export interface WorkoutPickIssue {
  code: WorkoutPickIssueCode;
  focus?: string;
  exercise?: string;
}

export const MIN_PICKS_PER_FOCUS = 2;
export const MAX_PICKS_PER_FOCUS = 10;

export type BuildFocus = Exclude<DayFocus, 'custom'>;

export interface WorkoutPickCheck {
  issues: WorkoutPickIssue[];
  preferred: Partial<Record<BuildFocus, string[]>>;
  pickCount: number;
}

export function checkWorkoutDraft(
  draft: WorkoutDraft,
  input: {
    /** Code → exercise, exactly the eligible catalogue sent to the model. */
    catalogue: ReadonlyMap<string, ExerciseInfo>;
    /** The distinct day focuses of the plan, as given to the model. */
    focuses: readonly BuildFocus[];
  },
): WorkoutPickCheck {
  const issues: WorkoutPickIssue[] = [];
  const preferred: Partial<Record<BuildFocus, string[]>> = {};
  let pickCount = 0;
  const seen = new Set<string>();

  for (const day of draft.days) {
    const focus = day.focus as BuildFocus;
    if (!input.focuses.includes(focus) || seen.has(focus)) {
      issues.push({ code: 'focus_invalid', focus: day.focus });
      continue;
    }
    seen.add(focus);
    if (day.exercises.length > MAX_PICKS_PER_FOCUS) {
      issues.push({ code: 'too_many_exercises', focus });
    }
    const patterns = focusPatterns(focus);
    const ids: string[] = [];
    for (const code of day.exercises.slice(0, MAX_PICKS_PER_FOCUS)) {
      const ex = input.catalogue.get(code);
      if (!ex) {
        issues.push({ code: 'exercise_unknown', focus, exercise: code });
        continue;
      }
      if (!patterns.includes(ex.movementPattern)) {
        issues.push({ code: 'exercise_wrong_pattern', focus, exercise: code });
        continue;
      }
      if (ids.includes(ex.id)) {
        issues.push({ code: 'exercise_repeated', focus, exercise: code });
        continue;
      }
      ids.push(ex.id);
    }
    if (ids.length < MIN_PICKS_PER_FOCUS) issues.push({ code: 'too_few_exercises', focus });
    preferred[focus] = ids;
    pickCount += ids.length;
  }
  for (const focus of input.focuses) {
    if (!seen.has(focus)) issues.push({ code: 'focus_missing', focus });
  }
  return { issues, preferred, pickCount };
}
