import type { ExerciseInfo } from './exercise.js';
import { addMuscleSets } from './plan.js';
import { e1rm, isWorkingSet, type LoggedSet } from './progression.js';
import type { Muscle, PrType } from './vocab.js';

export interface SessionExercise {
  exerciseId: string;
  sets: readonly LoggedSet[];
}

export interface SessionTotals {
  volumeKg: number;
  setCount: number;
  durationMin: number;
  muscleSets: Partial<Record<Muscle, number>>;
}

/** Longest a logged session can count for (a forgotten timer shouldn't skew stats). */
export const MAX_SESSION_MINUTES = 300;

/** Server-computed totals for a session (warm-up sets don't count). */
export function sessionTotals(
  exercises: readonly SessionExercise[],
  library: ReadonlyMap<string, Pick<ExerciseInfo, 'primaryMuscles' | 'secondaryMuscles'>>,
  startedAt: Date,
  endedAt?: Date,
): SessionTotals {
  let volume = 0;
  let setCount = 0;
  const muscleSets: Partial<Record<Muscle, number>> = {};
  for (const e of exercises) {
    const working = e.sets.filter(isWorkingSet);
    setCount += working.length;
    for (const s of working) volume += (s.weightKg ?? 0) * (s.reps ?? 0);
    const ex = library.get(e.exerciseId);
    if (ex && working.length) addMuscleSets(muscleSets, ex, working.length);
  }
  for (const m of Object.keys(muscleSets) as Muscle[]) {
    muscleSets[m] = Math.round((muscleSets[m] ?? 0) * 10) / 10;
  }
  const minutes = endedAt ? (endedAt.getTime() - startedAt.getTime()) / 60_000 : 0;
  return {
    volumeKg: Math.round(volume * 10) / 10,
    setCount,
    durationMin: Math.max(0, Math.min(MAX_SESSION_MINUTES, Math.round(minutes))),
    muscleSets,
  };
}

export interface SessionForPr {
  sessionId: string;
  achievedAt: Date;
  sets: readonly LoggedSet[];
}

export interface PrEvent {
  type: PrType;
  value: number;
  unit: 'kg' | 'reps' | 'sec' | 'm';
  sessionId: string;
  achievedAt: Date;
  /** The first value ever logged: a baseline rather than a beaten record. */
  baseline: boolean;
}

/** Candidate record values of one session for one exercise. */
function sessionValues(
  sets: readonly LoggedSet[],
  ex: Pick<ExerciseInfo, 'trackingType'>,
): Partial<Record<PrType, number>> {
  const working = sets.filter(isWorkingSet);
  const out: Partial<Record<PrType, number>> = {};
  const max = (xs: number[]) => (xs.length ? Math.max(...xs) : 0);
  switch (ex.trackingType) {
    case 'weight_reps': {
      const loaded = working.filter((s) => (s.weightKg ?? 0) > 0 && (s.reps ?? 0) >= 1);
      if (!loaded.length) break;
      out.max_weight = max(loaded.map((s) => s.weightKg ?? 0));
      const est = loaded.map((s) => e1rm(s.weightKg ?? 0, s.reps ?? 0)).filter((v) => v !== null);
      if (est.length) out.e1rm = max(est);
      out.max_volume_session =
        Math.round(loaded.reduce((sum, s) => sum + (s.weightKg ?? 0) * (s.reps ?? 0), 0) * 10) / 10;
      break;
    }
    case 'reps': {
      const reps = max(working.map((s) => s.reps ?? 0));
      if (reps > 0) out.max_reps = reps;
      break;
    }
    case 'time': {
      const sec = max(working.map((s) => s.durationSec ?? 0));
      if (sec > 0) out.best_time = sec;
      break;
    }
    case 'distance_time': {
      const m = max(working.map((s) => s.distanceM ?? 0));
      if (m > 0) out.max_distance = m;
      break;
    }
  }
  return out;
}

const UNIT: Record<PrType, PrEvent['unit']> = {
  max_weight: 'kg',
  e1rm: 'kg',
  max_reps: 'reps',
  max_volume_session: 'kg',
  best_time: 'sec',
  max_distance: 'm',
};

/**
 * The record timeline of one exercise: an event each time a value beats the previous best,
 * in chronological order. Recomputed from all sessions, so edits and deletes stay correct.
 */
export function prTimeline(
  sessions: readonly SessionForPr[],
  ex: Pick<ExerciseInfo, 'trackingType'>,
): PrEvent[] {
  const ordered = [...sessions].sort(
    (a, b) =>
      a.achievedAt.getTime() - b.achievedAt.getTime() || a.sessionId.localeCompare(b.sessionId),
  );
  const best: Partial<Record<PrType, number>> = {};
  const events: PrEvent[] = [];
  for (const session of ordered) {
    const values = sessionValues(session.sets, ex);
    for (const [type, value] of Object.entries(values) as [PrType, number][]) {
      const previous = best[type];
      if (previous === undefined || value > previous) {
        events.push({
          type,
          value,
          unit: UNIT[type],
          sessionId: session.sessionId,
          achievedAt: session.achievedAt,
          baseline: previous === undefined,
        });
        best[type] = value;
      }
    }
  }
  return events;
}

/** `YYYY-MM-DD` of an instant in an IANA time zone. */
export function localDateIn(timeZone: string, at: Date): string {
  return dateFormatter(timeZone).format(at);
}

// Building an Intl.DateTimeFormat costs far more than formatting with one, and this runs for
// every date in every request; formatters are immutable, so one per time zone is reused.
const DATE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = DATE_FORMATTERS.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    // Time zones are validated (IANA names), so the map stays small.
    DATE_FORMATTERS.set(timeZone, f);
  }
  return f;
}

const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since 1970-01-01 for a local date. */
export function dayNumber(localDate: string): number {
  const m = LOCAL_DATE.exec(localDate);
  if (!m) throw new RangeError(`not a local date: ${localDate}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

/** 0 = Sunday … 6 = Saturday. */
export function weekdayOf(localDate: string): number {
  return (dayNumber(localDate) + 4) % 7; // 1970-01-01 was a Thursday.
}

export function addDays(localDate: string, days: number): string {
  return new Date((dayNumber(localDate) + days) * 86_400_000).toISOString().slice(0, 10);
}

/** Plan week (1-based) a local date falls in; dates before the start count as week 1. */
export function planWeek(startLocalDate: string, localDate: string): number {
  return Math.max(1, Math.floor((dayNumber(localDate) - dayNumber(startLocalDate)) / 7) + 1);
}
