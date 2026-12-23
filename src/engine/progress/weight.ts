/**
 * Weight trend for progress screens and reports. Builds on ../trend.ts: an EMA that handles
 * irregular gaps, a ± band from the scatter around it, and a weekly rate. Trend statements are
 * never made from a single weigh-in: they need at least 3 weigh-ins spread over at least 7 days.
 */
import { emaSeries, linearTrend, type WeighIn } from '../trend.js';
import { dayNumber } from '../workout/session.js';

const DAY_MS = 86_400_000;
/** Minimum evidence for any statement about direction. */
export const STATEMENT_MIN_POINTS = 3;
export const STATEMENT_MIN_SPAN_DAYS = 7;
/** Below this weekly change the weight is described as stable. */
export const STABLE_KG_PER_WEEK = 0.1;
/** The band never shrinks below this (scales and hydration vary by a few hundred grams). */
const MIN_BAND_KG = 0.3;

export interface WeightPoint {
  localDate: string;
  weightKg: number;
}

export const WEIGHT_STATEMENTS = [
  'insufficient_data',
  'stable',
  'losing',
  'gaining',
  'no_clear_change',
] as const;
export type WeightStatement = (typeof WEIGHT_STATEMENTS)[number];

export interface WeightTrend {
  points: {
    localDate: string;
    weightKg: number;
    emaKg: number;
    bandLowKg: number | null;
    bandHighKg: number | null;
  }[];
  latestKg: number | null;
  emaKg: number | null;
  /** Least-squares change per week; null without enough evidence. */
  rateKgPerWeek: number | null;
  /** 95% interval of the rate; needs at least 4 weigh-ins. */
  ci95KgPerWeek: { min: number; max: number } | null;
  n: number;
  spanDays: number;
  statement: WeightStatement;
  /** `low` when based on only 3 weigh-ins (no interval). */
  confidence: 'low' | 'normal' | null;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Ordinary least-squares slope in kg per week. */
export function olsKgPerWeek(points: readonly WeighIn[]): number {
  const n = points.length;
  const t0 = Math.min(...points.map((p) => p.at));
  const xs = points.map((p) => (p.at - t0) / DAY_MS);
  const ys = points.map((p) => p.weightKg);
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - mx;
    sxx += dx * dx;
    sxy += dx * ((ys[i] ?? 0) - my);
  }
  return sxx === 0 ? 0 : (sxy / sxx) * 7;
}

/**
 * One point per local date is expected (the service keeps the last weigh-in of each day).
 * Points are sorted here, so input order doesn't matter.
 */
export function weightTrend(input: readonly WeightPoint[], halfLifeDays = 7): WeightTrend {
  const sorted = [...input].sort((a, b) => (a.localDate < b.localDate ? -1 : 1));
  const weighIns: WeighIn[] = sorted.map((p) => ({
    at: dayNumber(p.localDate) * DAY_MS,
    weightKg: p.weightKg,
  }));
  const ema = emaSeries(weighIns, halfLifeDays);
  const n = sorted.length;

  // Band: ±1.96 × the root-mean-square scatter of weigh-ins around the EMA.
  let band: number | null = null;
  if (n >= STATEMENT_MIN_POINTS) {
    const ms =
      sorted.reduce((s, p, i) => s + (p.weightKg - (ema[i]?.weightKg ?? p.weightKg)) ** 2, 0) / n;
    band = Math.max(MIN_BAND_KG, 1.96 * Math.sqrt(ms));
  }
  const points = sorted.map((p, i) => {
    const e = ema[i]?.weightKg ?? p.weightKg;
    return {
      localDate: p.localDate,
      weightKg: r1(p.weightKg),
      emaKg: r2(e),
      bandLowKg: band === null ? null : r2(e - band),
      bandHighKg: band === null ? null : r2(e + band),
    };
  });
  const first = sorted[0];
  const last = sorted[n - 1];
  const lastEma = ema[n - 1];
  const spanDays = first && last ? dayNumber(last.localDate) - dayNumber(first.localDate) : 0;

  const base = {
    points,
    latestKg: last ? r1(last.weightKg) : null,
    emaKg: lastEma ? r2(lastEma.weightKg) : null,
    n,
    spanDays,
  };
  if (n < STATEMENT_MIN_POINTS || spanDays < STATEMENT_MIN_SPAN_DAYS) {
    return {
      ...base,
      rateKgPerWeek: null,
      ci95KgPerWeek: null,
      statement: 'insufficient_data',
      confidence: null,
    };
  }

  const lt = linearTrend(weighIns);
  const rate = lt ? lt.slopeKgPerWeek : r3(olsKgPerWeek(weighIns));
  const ci = lt ? lt.ci95KgPerWeek : null;
  let statement: WeightStatement;
  if (Math.abs(rate) < STABLE_KG_PER_WEEK) statement = 'stable';
  else if (ci && ci.min <= 0 && ci.max >= 0) statement = 'no_clear_change';
  else statement = rate < 0 ? 'losing' : 'gaining';
  return {
    ...base,
    rateKgPerWeek: rate,
    ci95KgPerWeek: ci,
    statement,
    confidence: lt ? 'normal' : 'low',
  };
}

export const GOAL_PACE = [
  'on_track',
  'slower_than_planned',
  'faster_than_planned',
  'unknown',
] as const;
export type GoalPace = (typeof GOAL_PACE)[number];

/**
 * Compares the measured rate with the planned weekly change from the targets.
 * Within half to double the planned rate counts as on track; maintenance allows ±0.25 kg/week.
 */
export function goalPace(
  trend: Pick<WeightTrend, 'statement' | 'rateKgPerWeek'>,
  plannedKgPerWeek: number,
): GoalPace {
  if (trend.statement === 'insufficient_data' || trend.rateKgPerWeek === null) return 'unknown';
  const rate = trend.rateKgPerWeek;
  if (Math.abs(plannedKgPerWeek) < 0.05)
    return Math.abs(rate) <= 0.25 ? 'on_track' : 'faster_than_planned';
  const ratio = rate / plannedKgPerWeek;
  if (ratio < 0.5) return 'slower_than_planned';
  if (ratio > 2) return 'faster_than_planned';
  return 'on_track';
}
