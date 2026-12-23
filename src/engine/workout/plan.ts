import type { IntensityCap } from '../targets.js';
import type { Goal } from '../vocab.js';
import type { ExerciseInfo } from './exercise.js';
import type { Muscle, ProgressionScheme, Split } from './vocab.js';

export interface Text {
  en: string;
  hi?: string | undefined;
}

export const DAY_FOCUSES = [
  'full_body_a',
  'full_body_b',
  'upper',
  'lower',
  'push',
  'pull',
  'legs',
  'circuit',
  'cardio_core',
  'mobility',
  'custom',
] as const;
export type DayFocus = (typeof DAY_FOCUSES)[number];

export interface PlanItem {
  /** Stable within a plan; swaps keep it. */
  itemId: string;
  exerciseId: string;
  order: number;
  supersetGroup?: string | undefined;
  sets: number;
  /** For rep-based exercises. */
  repRange?: [number, number] | undefined;
  /** For timed exercises (holds, cardio, mobility). */
  durationSecRange?: [number, number] | undefined;
  targetRpe?: number | undefined;
  restSec: number;
  startingLoadKg?: number | undefined;
  notes?: Text | undefined;
  progression: { scheme: ProgressionScheme; incrementKg?: number | undefined };
}

export interface PlanDay {
  dayIndex: number;
  title: Text;
  focus: DayFocus;
  focusMuscles: Muscle[];
  estimatedMinutes: number;
  items: PlanItem[];
}

export interface PlanScheduleEntry {
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  dayIndex: number;
}

export interface PlanBody {
  name: Text;
  goal: Goal;
  weeks: number;
  split: Split | 'custom';
  schedule: PlanScheduleEntry[];
  days: PlanDay[];
}

/** RPE ceilings per intensity cap (RPE 10 = no reps left). */
export const RPE_CAP: Record<IntensityCap, number> = { low: 6, moderate: 8, high: 10 };

export const WARMUP_MINUTES = 5;
const SECONDS_PER_REP = 3;
const SET_SETUP_SEC = 10;
const TRANSITION_SEC = 60;

/** Seconds of work in one set of the item. */
export function workSecondsPerSet(
  item: Pick<PlanItem, 'repRange' | 'durationSecRange'>,
  ex: Pick<ExerciseInfo, 'unilateral'>,
): number {
  let sec: number;
  if (item.durationSecRange) {
    sec = (item.durationSecRange[0] + item.durationSecRange[1]) / 2;
  } else {
    const [lo, hi] = item.repRange ?? [10, 10];
    sec = ((lo + hi) / 2) * SECONDS_PER_REP + SET_SETUP_SEC;
  }
  return ex.unilateral ? sec * 2 : sec;
}

/** Estimated seconds for one item: work, rest between sets, and moving to the next exercise. */
export function itemSeconds(
  item: Pick<PlanItem, 'sets' | 'restSec' | 'repRange' | 'durationSecRange'>,
  ex: Pick<ExerciseInfo, 'unilateral'>,
): number {
  return item.sets * workSecondsPerSet(item, ex) + (item.sets - 1) * item.restSec + TRANSITION_SEC;
}

/** Estimated minutes for a day, including a warm-up. */
export function dayMinutes(
  items: readonly Pick<
    PlanItem,
    'sets' | 'restSec' | 'repRange' | 'durationSecRange' | 'exerciseId'
  >[],
  library: ReadonlyMap<string, Pick<ExerciseInfo, 'unilateral'>>,
): number {
  const sec = items.reduce((sum, item) => {
    const ex = library.get(item.exerciseId);
    return sum + (ex ? itemSeconds(item, ex) : 0);
  }, 0);
  return Math.ceil(WARMUP_MINUTES + sec / 60);
}

/** Default training weekdays for a number of sessions (Mon-first, spread out). */
export const DEFAULT_WEEKDAYS: Record<number, number[]> = {
  1: [1],
  2: [1, 4],
  3: [1, 3, 5],
  4: [1, 2, 4, 5],
  5: [1, 2, 3, 5, 6],
  6: [1, 2, 3, 4, 5, 6],
  7: [0, 1, 2, 3, 4, 5, 6],
};

/** Hard sets a muscle gets from one set: 1 if primary, ½ if secondary. */
export function addMuscleSets(
  into: Partial<Record<Muscle, number>>,
  ex: Pick<ExerciseInfo, 'primaryMuscles' | 'secondaryMuscles'>,
  sets: number,
): void {
  for (const m of ex.primaryMuscles) into[m] = (into[m] ?? 0) + sets;
  for (const m of ex.secondaryMuscles) {
    if (!ex.primaryMuscles.includes(m)) into[m] = (into[m] ?? 0) + sets / 2;
  }
}

/** Weekly hard sets per muscle for a plan, counting each scheduled day once per week. */
export function weeklyMuscleSets(
  plan: Pick<PlanBody, 'schedule' | 'days'>,
  library: ReadonlyMap<string, Pick<ExerciseInfo, 'primaryMuscles' | 'secondaryMuscles'>>,
): Partial<Record<Muscle, number>> {
  const out: Partial<Record<Muscle, number>> = {};
  for (const entry of plan.schedule) {
    const day = plan.days.find((d) => d.dayIndex === entry.dayIndex);
    for (const item of day?.items ?? []) {
      const ex = library.get(item.exerciseId);
      if (ex) addMuscleSets(out, ex, item.sets);
    }
  }
  for (const m of Object.keys(out) as Muscle[]) out[m] = Math.round((out[m] ?? 0) * 10) / 10;
  return out;
}

/** Sets to do in a given plan week: week 1 is a ramp-in at ~60 % of the volume. */
export function prescribedSets(sets: number, weekNumber: number): number {
  return weekNumber <= 1 ? Math.max(1, Math.ceil(sets * 0.6)) : sets;
}
