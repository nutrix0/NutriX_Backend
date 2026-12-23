/**
 * Strength and volume series for reports: estimated one-rep max per exercise over time and hard
 * sets per muscle. Pure; sessions come from the workout log.
 */
import { e1rm, isWorkingSet, type LoggedSet } from '../workout/progression.js';

export interface SessionForProgress {
  localDate: string;
  exercises: readonly { exerciseId: string; sets: readonly LoggedSet[] }[];
  muscleSets?: Readonly<Record<string, number>>;
}

export interface E1rmSeries {
  exerciseId: string;
  /** Best estimate per session date. */
  points: { localDate: string; e1rmKg: number }[];
  firstKg: number;
  bestKg: number;
  lastKg: number;
  /** last − first; null with a single point (no claim from one session). */
  changeKg: number | null;
  changePct: number | null;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

/**
 * e1RM per exercise and date (best working set of 1–12 reps). Exercises are ordered by number of
 * sessions, then by id for determinism; only the first `limit` are returned.
 */
export function e1rmProgression(sessions: readonly SessionForProgress[], limit = 5): E1rmSeries[] {
  const byExercise = new Map<string, Map<string, number>>();
  for (const s of sessions) {
    for (const ex of s.exercises) {
      const best = ex.sets
        .filter(isWorkingSet)
        .map((set) => e1rm(set.weightKg ?? 0, set.reps ?? 0))
        .filter((v): v is number => v !== null)
        .reduce<number | null>((m, v) => (m === null || v > m ? v : m), null);
      if (best === null) continue;
      const dates = byExercise.get(ex.exerciseId) ?? new Map<string, number>();
      dates.set(s.localDate, Math.max(dates.get(s.localDate) ?? 0, best));
      byExercise.set(ex.exerciseId, dates);
    }
  }
  const series: E1rmSeries[] = [...byExercise.entries()].map(([exerciseId, dates]) => {
    const points = [...dates.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([localDate, kg]) => ({ localDate, e1rmKg: r1(kg) }));
    const first = points[0]?.e1rmKg ?? 0;
    const last = points.at(-1)?.e1rmKg ?? 0;
    const multi = points.length > 1;
    return {
      exerciseId,
      points,
      firstKg: first,
      bestKg: Math.max(...points.map((p) => p.e1rmKg)),
      lastKg: last,
      changeKg: multi ? r1(last - first) : null,
      changePct: multi && first > 0 ? Math.round(((last - first) / first) * 1000) / 10 : null,
    };
  });
  return series
    .sort((a, b) => b.points.length - a.points.length || (a.exerciseId < b.exerciseId ? -1 : 1))
    .slice(0, limit);
}

/** Hard sets per muscle summed over sessions (fractional credit kept to one decimal). */
export function setsPerMuscle(
  sessions: readonly Pick<SessionForProgress, 'muscleSets'>[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of sessions)
    for (const [m, n] of Object.entries(s.muscleSets ?? {})) out[m] = r1((out[m] ?? 0) + n);
  return out;
}
