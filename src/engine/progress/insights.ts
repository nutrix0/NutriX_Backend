/**
 * Deterministic insights for weekly and monthly summaries: a code, parameters for the localized
 * message, and a tone. Rules need enough data before they speak (no claims from one day).
 */
import type { IntakeSummary, WorkoutAdherence } from './adherence.js';
import type { GoalPace, WeightTrend } from './weight.js';

export const INSIGHT_CODES = [
  'weight_trend_on_track',
  'weight_trend_slower',
  'weight_trend_faster',
  'weight_trend_stable',
  'weight_need_more_weigh_ins',
  'protein_below_target_most_days',
  'protein_target_met_most_days',
  'calories_above_range_most_days',
  'calories_below_range_most_days',
  'calories_in_range_most_days',
  'logging_gaps',
  'workouts_all_done',
  'workouts_mostly_done',
  'workouts_missed_many',
  'water_target_met_most_days',
  'water_below_target_most_days',
  'sleep_short',
  'new_personal_records',
] as const;
export type InsightCode = (typeof INSIGHT_CODES)[number];

export interface Insight {
  code: InsightCode;
  tone: 'positive' | 'neutral' | 'attention';
  params: Record<string, number>;
}

export interface InsightInput {
  /** Days of the range that have passed (≤ range length). */
  elapsedDays: number;
  weight: Pick<WeightTrend, 'statement' | 'rateKgPerWeek' | 'n'> | null;
  pace: GoalPace;
  /** Whether the user tracks weight towards a change (loss/gain goal). */
  weightGoalActive: boolean;
  intake: IntakeSummary | null;
  /** False when screening hides calorie numbers: no calorie insights then. */
  showCalories: boolean;
  workouts: WorkoutAdherence | null;
  water: { daysMet: number; daysLogged: number } | null;
  sleep: { avgHours: number | null; nights: number } | null;
  newRecords: number;
}

/** Need at least this many logged days before judging intake. */
export const MIN_LOGGED_DAYS = 3;
const MOST = 0.5;

export function insights(i: InsightInput): Insight[] {
  const out: Insight[] = [];
  const add = (code: InsightCode, tone: Insight['tone'], params: Record<string, number> = {}) =>
    out.push({ code, tone, params });

  if (i.weight) {
    if (i.weight.statement === 'insufficient_data') {
      if (i.weightGoalActive)
        add('weight_need_more_weigh_ins', 'neutral', { weighIns: i.weight.n });
    } else if (i.weightGoalActive && i.weight.rateKgPerWeek !== null) {
      const rate = Math.abs(i.weight.rateKgPerWeek);
      if (i.pace === 'on_track') add('weight_trend_on_track', 'positive', { rateKgPerWeek: rate });
      else if (i.pace === 'slower_than_planned')
        add('weight_trend_slower', 'neutral', { rateKgPerWeek: rate });
      else if (i.pace === 'faster_than_planned')
        add('weight_trend_faster', 'attention', { rateKgPerWeek: rate });
    } else if (i.weight.statement === 'stable') add('weight_trend_stable', 'neutral');
  }

  if (i.intake) {
    const n = i.intake.loggedDays;
    if (i.elapsedDays >= 3 && n < i.elapsedDays * MOST)
      add('logging_gaps', 'neutral', { loggedDays: n, days: i.elapsedDays });
    if (n >= MIN_LOGGED_DAYS) {
      const below = n - i.intake.daysProteinMet;
      if (below / n > MOST)
        add('protein_below_target_most_days', 'attention', { days: below, loggedDays: n });
      else if (i.intake.daysProteinMet / n > MOST)
        add('protein_target_met_most_days', 'positive', {
          days: i.intake.daysProteinMet,
          loggedDays: n,
        });
      if (i.showCalories) {
        if (i.intake.daysAboveRange / n > MOST)
          add('calories_above_range_most_days', 'attention', {
            days: i.intake.daysAboveRange,
            loggedDays: n,
          });
        else if (i.intake.daysBelowRange / n > MOST)
          add('calories_below_range_most_days', 'attention', {
            days: i.intake.daysBelowRange,
            loggedDays: n,
          });
        else if (i.intake.daysInRange / n > MOST)
          add('calories_in_range_most_days', 'positive', {
            days: i.intake.daysInRange,
            loggedDays: n,
          });
      }
    }
  }

  if (i.workouts && i.workouts.scheduled > 0) {
    const { done, scheduled } = i.workouts;
    if (done >= scheduled) add('workouts_all_done', 'positive', { done, scheduled });
    else if (done / scheduled >= MOST) add('workouts_mostly_done', 'positive', { done, scheduled });
    else if (scheduled >= 2) add('workouts_missed_many', 'attention', { done, scheduled });
  }

  if (i.water && i.water.daysLogged >= MIN_LOGGED_DAYS) {
    const { daysMet, daysLogged } = i.water;
    if (daysMet / daysLogged > MOST)
      add('water_target_met_most_days', 'positive', { days: daysMet, loggedDays: daysLogged });
    else
      add('water_below_target_most_days', 'attention', {
        days: daysLogged - daysMet,
        loggedDays: daysLogged,
      });
  }

  if (
    i.sleep &&
    i.sleep.nights >= MIN_LOGGED_DAYS &&
    i.sleep.avgHours !== null &&
    i.sleep.avgHours < 7
  )
    add('sleep_short', 'attention', { avgHours: i.sleep.avgHours, nights: i.sleep.nights });

  if (i.newRecords > 0) add('new_personal_records', 'positive', { count: i.newRecords });
  return out;
}
