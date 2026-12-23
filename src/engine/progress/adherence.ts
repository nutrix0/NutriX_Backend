/**
 * Adherence and intake-vs-target arithmetic for reports. Pure; the service supplies the data.
 */
import { addDays } from '../workout/session.js';

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);
const r1 = (v: number) => Math.round(v * 10) / 10;

export interface WorkoutAdherence {
  scheduled: number;
  /** Scheduled days with a completed session (or made up before the next scheduled day). */
  done: number;
  /** Completed sessions on unscheduled days that weren't make-ups. */
  extra: number;
  pct: number | null;
}

/** Workouts done vs scheduled within [from, to]; `to` should already be capped at today. */
export function workoutAdherence(
  scheduled: Iterable<string>,
  completed: Iterable<string>,
  from: string,
  to: string,
): WorkoutAdherence {
  const inRange = (d: string) => d >= from && d <= to;
  const sched = [...new Set(scheduled)].filter(inRange).sort();
  const done = new Set([...completed].filter(inRange));
  let hit = 0;
  const usedForMakeUp = new Set<string>();
  sched.forEach((d, i) => {
    if (done.has(d)) {
      hit += 1;
      return;
    }
    // Made up on an unscheduled day before the next scheduled day (or the end of the range).
    const next = sched[i + 1] ?? addDays(to, 1);
    const schedSet = new Set(sched);
    for (let x = addDays(d, 1); x < next && x <= to; x = addDays(x, 1)) {
      if (done.has(x) && !schedSet.has(x) && !usedForMakeUp.has(x)) {
        usedForMakeUp.add(x);
        hit += 1;
        return;
      }
    }
  });
  const schedSet = new Set(sched);
  const extra = [...done].filter((d) => !schedSet.has(d) && !usedForMakeUp.has(d)).length;
  return { scheduled: sched.length, done: hit, extra, pct: pct(hit, sched.length) };
}

export interface IntakeDayInput {
  localDate: string;
  /** Number of food entries logged that day. */
  entries: number;
  kcal: number;
  proteinG: number;
}

export interface IntakeTargets {
  kcal: number;
  kcalRange: { min: number; max: number };
  proteinG: number;
}

/** Protein counts as met at 90% of target (the planner's own tolerance). */
export const PROTEIN_MET_RATIO = 0.9;

export interface IntakeDay {
  localDate: string;
  logged: boolean;
  kcal: number | null;
  kcalPct: number | null;
  /** Within the target calorie range. */
  inRange: boolean | null;
  proteinG: number | null;
  proteinPct: number | null;
  proteinMet: boolean | null;
}

export interface IntakeSummary {
  days: IntakeDay[];
  loggedDays: number;
  avgKcal: number | null;
  avgProteinG: number | null;
  daysInRange: number;
  daysAboveRange: number;
  daysBelowRange: number;
  daysProteinMet: number;
}

/** Days without any entry don't count towards averages (an empty log isn't a zero-calorie day). */
export function intakeVsTarget(
  days: readonly IntakeDayInput[],
  targets: IntakeTargets,
): IntakeSummary {
  const out: IntakeDay[] = days.map((d) => {
    if (d.entries === 0)
      return {
        localDate: d.localDate,
        logged: false,
        kcal: null,
        kcalPct: null,
        inRange: null,
        proteinG: null,
        proteinPct: null,
        proteinMet: null,
      };
    return {
      localDate: d.localDate,
      logged: true,
      kcal: Math.round(d.kcal),
      kcalPct: pct(d.kcal, targets.kcal),
      inRange: d.kcal >= targets.kcalRange.min && d.kcal <= targets.kcalRange.max,
      proteinG: r1(d.proteinG),
      proteinPct: pct(d.proteinG, targets.proteinG),
      proteinMet: d.proteinG >= targets.proteinG * PROTEIN_MET_RATIO,
    };
  });
  const logged = days.filter((d) => d.entries > 0);
  return {
    days: out,
    loggedDays: logged.length,
    avgKcal: logged.length
      ? Math.round(logged.reduce((s, d) => s + d.kcal, 0) / logged.length)
      : null,
    avgProteinG: logged.length
      ? r1(logged.reduce((s, d) => s + d.proteinG, 0) / logged.length)
      : null,
    daysInRange: out.filter((d) => d.inRange === true).length,
    daysAboveRange: logged.filter((d) => d.kcal > targets.kcalRange.max).length,
    daysBelowRange: logged.filter((d) => d.kcal < targets.kcalRange.min).length,
    daysProteinMet: out.filter((d) => d.proteinMet === true).length,
  };
}

export interface HeatmapDay {
  localDate: string;
  workout: boolean;
  logged: boolean;
  water: boolean;
  /** 0–3: one point each for a workout, any food log, and reaching the water target. */
  level: number;
}

/** Consistency heatmap series for [from, to]. */
export function consistencyHeatmap(
  from: string,
  to: string,
  sets: { workout: ReadonlySet<string>; logged: ReadonlySet<string>; water: ReadonlySet<string> },
): HeatmapDay[] {
  const out: HeatmapDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const workout = sets.workout.has(d);
    const logged = sets.logged.has(d);
    const water = sets.water.has(d);
    out.push({
      localDate: d,
      workout,
      logged,
      water,
      level: Number(workout) + Number(logged) + Number(water),
    });
  }
  return out;
}

/** Mean of the non-null values, or null. */
export function mean(values: readonly (number | null | undefined)[], digits = 1): number | null {
  const v = values.filter((x): x is number => typeof x === 'number');
  if (!v.length) return null;
  const f = 10 ** digits;
  return Math.round((v.reduce((s, x) => s + x, 0) / v.length) * f) / f;
}
