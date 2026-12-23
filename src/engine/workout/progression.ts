import type { ExerciseInfo } from './exercise.js';
import type { PlanItem } from './plan.js';
import type { SetType } from './vocab.js';

export interface LoggedSet {
  setType: SetType;
  weightKg?: number | undefined;
  reps?: number | undefined;
  durationSec?: number | undefined;
  distanceM?: number | undefined;
  rpe?: number | undefined;
}

/** One past performance of an exercise: its working sets in one session. */
export interface Performance {
  sessionId: string;
  date: string;
  sets: readonly LoggedSet[];
}

/** e1RM is only estimated from sets of 1–12 reps; higher reps are too unreliable. */
export const E1RM_MAX_REPS = 12;

/** Epley estimate of a one-rep max, rounded to 0.1 kg. */
export function e1rm(weightKg: number, reps: number): number | null {
  if (!(weightKg > 0) || !Number.isInteger(reps) || reps < 1 || reps > E1RM_MAX_REPS) return null;
  const value = reps === 1 ? weightKg : weightKg * (1 + reps / 30);
  return Math.round(value * 10) / 10;
}

export const isWorkingSet = (s: Pick<LoggedSet, 'setType'>) => s.setType !== 'warmup';

/** Rounds a load to the nearest step (e.g. 2.5 kg plates). */
export function roundToStep(kg: number, step: number): number {
  if (!(step > 0)) return Math.round(kg * 2) / 2;
  return Math.round(Math.round(kg / step) * step * 100) / 100;
}

export const SUGGESTION_KINDS = [
  'start',
  'increase_load',
  'add_reps',
  'repeat',
  'deload',
  'progress_exercise',
  'add_time',
] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

export interface OverloadSuggestion {
  kind: SuggestionKind;
  sets: number;
  weightKg?: number | undefined;
  reps?: [number, number] | undefined;
  durationSec?: number | undefined;
  /** For `progress_exercise`: a harder variation to move to. */
  progressionExerciseId?: string | undefined;
  /** Based on these sessions, newest first. */
  basedOn: string[];
}

const DELOAD_FACTOR = 0.9;
const MAX_TIMED_HOLD_SEC = 120;

/**
 * Deterministic next-session target (double progression). `history` is newest first.
 * - All working sets at the top of the rep range (and RPE not above target + 0.5): add load.
 * - Two sessions in a row with a set below the bottom of the range: deload ~10 %.
 * - Otherwise: same load, aim for more reps.
 */
export function suggestNext(
  item: Pick<
    PlanItem,
    'sets' | 'repRange' | 'durationSecRange' | 'targetRpe' | 'progression' | 'startingLoadKg'
  >,
  ex: Pick<ExerciseInfo, 'trackingType' | 'progressionIds'>,
  history: readonly Performance[],
): OverloadSuggestion {
  const last = history[0];
  const lastWorking = last?.sets.filter(isWorkingSet) ?? [];
  const sets = item.sets;
  if (!last || !lastWorking.length) {
    return {
      kind: 'start',
      sets,
      ...(item.repRange ? { reps: item.repRange } : {}),
      ...(item.startingLoadKg !== undefined ? { weightKg: item.startingLoadKg } : {}),
      ...(item.durationSecRange ? { durationSec: item.durationSecRange[0] } : {}),
      basedOn: [],
    };
  }
  const basedOn = [last.sessionId];

  if (ex.trackingType === 'time' || ex.trackingType === 'distance_time') {
    const best = Math.max(...lastWorking.map((s) => s.durationSec ?? 0));
    const [lo, hi] = item.durationSecRange ?? [best, best];
    const allTop = lastWorking.every((s) => (s.durationSec ?? 0) >= hi);
    if (ex.trackingType === 'time' && allTop && hi < MAX_TIMED_HOLD_SEC) {
      return { kind: 'add_time', sets, durationSec: Math.min(MAX_TIMED_HOLD_SEC, hi + 5), basedOn };
    }
    return { kind: 'repeat', sets, durationSec: Math.max(lo, Math.min(hi, best)), basedOn };
  }

  const [lo, hi] = item.repRange ?? [8, 12];
  const repsOf = (s: LoggedSet) => s.reps ?? 0;
  const rpeOk = lastWorking.every(
    (s) => s.rpe === undefined || item.targetRpe === undefined || s.rpe <= item.targetRpe + 0.5,
  );
  // Load goes up only when every prescribed set reached the top of the range.
  const allTop = lastWorking.length >= sets && lastWorking.every((s) => repsOf(s) >= hi);
  const belowFloor = (p: Performance | undefined) =>
    !!p && p.sets.filter(isWorkingSet).some((s) => repsOf(s) < lo);

  if (ex.trackingType === 'reps') {
    if (allTop && rpeOk) {
      const harder = ex.progressionIds?.[0];
      if (harder)
        return {
          kind: 'progress_exercise',
          sets,
          progressionExerciseId: harder,
          reps: [lo, hi],
          basedOn,
        };
      return { kind: 'add_reps', sets, reps: [lo + 2, hi + 2], basedOn };
    }
    return { kind: 'add_reps', sets, reps: [lo, hi], basedOn };
  }

  // weight_reps
  const loads = lastWorking.map((s) => s.weightKg ?? 0);
  const topLoad = Math.max(...loads);
  const step = item.progression.incrementKg ?? 2.5;
  if (allTop && rpeOk && topLoad > 0) {
    return {
      kind: 'increase_load',
      sets,
      weightKg: roundToStep(topLoad + step, step),
      reps: [lo, hi],
      basedOn,
    };
  }
  if (belowFloor(last) && belowFloor(history[1]) && topLoad > 0) {
    const second = history[1];
    return {
      kind: 'deload',
      sets,
      weightKg: roundToStep(topLoad * DELOAD_FACTOR, step),
      reps: [lo, hi],
      basedOn: second ? [last.sessionId, second.sessionId] : basedOn,
    };
  }
  return {
    kind: topLoad > 0 ? 'add_reps' : 'repeat',
    sets,
    ...(topLoad > 0 ? { weightKg: topLoad } : {}),
    reps: [lo, hi],
    basedOn,
  };
}
