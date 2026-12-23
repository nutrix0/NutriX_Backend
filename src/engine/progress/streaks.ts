/**
 * Streaks, computed from data (never stored as counters that can drift). All dates are local
 * dates in the user's time zone. "Today" never breaks a streak: it may still be completed.
 */
import { addDays, dayNumber, weekdayOf } from '../workout/session.js';

export interface Streak {
  current: number;
  longest: number;
  /** Last local date that counted towards the streak. */
  lastLocalDate: string | null;
}

/** Monday of the week a date is in (weeks start on Monday). */
export const mondayOf = (localDate: string) =>
  addDays(localDate, -((weekdayOf(localDate) + 6) % 7));

/**
 * Consecutive qualifying days (logging, water). The current run may end today or yesterday:
 * not having logged yet today doesn't reset it.
 */
export function dailyStreak(qualifying: Iterable<string>, today: string): Streak {
  const dates = [...new Set(qualifying)].filter((d) => d <= today).sort();
  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const d of dates) {
    run = prev !== null && dayNumber(d) - dayNumber(prev) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }
  const last = dates.at(-1) ?? null;
  const alive = last !== null && dayNumber(today) - dayNumber(last) <= 1;
  return { current: alive ? run : 0, longest, lastLocalDate: last };
}

export interface WorkoutStreakInput {
  /** Scheduled workout dates (from the plans' schedules), any order. */
  scheduled: Iterable<string>;
  /** Dates with at least one completed session. */
  completed: Iterable<string>;
  today: string;
  /** Missed scheduled days forgiven per Monday-week (default 1). */
  freezesPerWeek?: number;
}

export interface WorkoutStreak extends Streak {
  /** Freezes used in the current week. */
  freezesUsedThisWeek: number;
}

/**
 * Counts completed scheduled workouts in a row. A scheduled day that was missed can be made up
 * on an unscheduled day before the next scheduled one (training Wednesday instead of Tuesday
 * still counts). A miss that isn't made up uses the week's freeze; without one, the streak resets.
 */
export function workoutStreak(input: WorkoutStreakInput): WorkoutStreak {
  const freezes = input.freezesPerWeek ?? 1;
  const today = input.today;
  const scheduled = new Set([...input.scheduled].filter((d) => d <= today));
  const completed = new Set([...input.completed].filter((d) => d <= today));
  const first = [...scheduled, ...completed].sort()[0];
  const used = new Map<string, number>();
  let current = 0;
  let longest = 0;
  let last: string | null = null;
  let pendingMiss: string | null = null;

  const resolveMiss = (miss: string) => {
    const week = mondayOf(miss);
    const n = used.get(week) ?? 0;
    if (n < freezes) used.set(week, n + 1);
    else current = 0;
  };
  const count = (d: string) => {
    current += 1;
    longest = Math.max(longest, current);
    last = d;
  };

  if (first) {
    for (let d = first; d <= today; d = addDays(d, 1)) {
      if (scheduled.has(d)) {
        if (pendingMiss) {
          resolveMiss(pendingMiss);
          pendingMiss = null;
        }
        if (completed.has(d)) count(d);
        else if (d !== today) pendingMiss = d;
      } else if (completed.has(d) && pendingMiss) {
        pendingMiss = null;
        count(d);
      }
    }
  }
  // A miss whose make-up window is still open (no later scheduled day yet) doesn't break it.
  return {
    current,
    longest,
    lastLocalDate: last,
    freezesUsedThisWeek: used.get(mondayOf(today)) ?? 0,
  };
}

/**
 * Scheduled dates from a history of plans. Each plan covers its start date until the day before
 * the next plan's start (the last one until `to`), or until its own end date (archived without a
 * successor) if that is earlier. Weekdays are 0 = Sunday … 6 = Saturday.
 */
export function scheduledDates(
  plans: readonly {
    startLocalDate: string;
    weekdays: readonly number[];
    endLocalDate?: string | undefined;
  }[],
  from: string,
  to: string,
): string[] {
  const sorted = [...plans].sort((a, b) => (a.startLocalDate < b.startLocalDate ? -1 : 1));
  const out: string[] = [];
  sorted.forEach((plan, i) => {
    const next = sorted[i + 1];
    let end = next ? addDays(next.startLocalDate, -1) : to;
    if (plan.endLocalDate && plan.endLocalDate < end) end = plan.endLocalDate;
    const start = plan.startLocalDate > from ? plan.startLocalDate : from;
    const days = new Set(plan.weekdays);
    for (let d = start; d <= end && d <= to; d = addDays(d, 1))
      if (days.has(weekdayOf(d))) out.push(d);
  });
  return out;
}
