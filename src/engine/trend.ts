/**
 * Weight-trend maths. Daily weight swings by 0.5–2 kg with water and gut content, so users see
 * a smoothed trend and a rate with its uncertainty, not raw day-to-day changes.
 */

export interface WeighIn {
  /** Epoch milliseconds. */
  at: number;
  weightKg: number;
}

const DAY_MS = 86_400_000;

/**
 * Exponential moving average that handles irregular gaps: a point's weight decays with the
 * time since the previous one, so a missed week counts as a week, not one step.
 */
export function emaSeries(points: readonly WeighIn[], halfLifeDays = 7): WeighIn[] {
  if (!(halfLifeDays > 0)) throw new RangeError('halfLifeDays must be positive');
  const sorted = [...points].sort((a, b) => a.at - b.at);
  const out: WeighIn[] = [];
  let prev: WeighIn | undefined;
  for (const p of sorted) {
    if (!prev) {
      prev = { at: p.at, weightKg: p.weightKg };
    } else {
      const days = Math.max(0, (p.at - prev.at) / DAY_MS);
      const alpha = 1 - Math.pow(0.5, days / halfLifeDays);
      prev = { at: p.at, weightKg: prev.weightKg + alpha * (p.weightKg - prev.weightKg) };
    }
    out.push(prev);
  }
  return out;
}

export interface LinearTrend {
  slopeKgPerWeek: number;
  standardErrorKgPerWeek: number;
  /** 95% confidence interval for the weekly rate (Student's t). */
  ci95KgPerWeek: { min: number; max: number };
  n: number;
  spanDays: number;
}

/** Two-sided 95% Student's t critical values by degrees of freedom. */
const T95: Record<number, number> = {
  1: 12.706,
  2: 4.303,
  3: 3.182,
  4: 2.776,
  5: 2.571,
  6: 2.447,
  7: 2.365,
  8: 2.306,
  9: 2.262,
  10: 2.228,
  12: 2.179,
  15: 2.131,
  20: 2.086,
  25: 2.06,
  30: 2.042,
  40: 2.021,
  60: 2.0,
  120: 1.98,
};

export function tCritical95(df: number): number {
  if (df < 1) throw new RangeError('df must be at least 1');
  if (df > 120) return 1.96;
  // Use the nearest tabulated df at or below this one, which is conservative (larger t).
  const keys = Object.keys(T95)
    .map(Number)
    .filter((k) => k <= df);
  return T95[Math.max(...keys)] ?? 12.706;
}

export const TREND_MIN_POINTS = 4;
export const TREND_MIN_SPAN_DAYS = 7;

/**
 * Ordinary least-squares weight-vs-time slope. Returns null with fewer than 4 weigh-ins or
 * less than a week of data, where a rate would mostly be noise.
 */
export function linearTrend(points: readonly WeighIn[]): LinearTrend | null {
  const n = points.length;
  if (n < TREND_MIN_POINTS) return null;
  const t0 = Math.min(...points.map((p) => p.at));
  const xs = points.map((p) => (p.at - t0) / DAY_MS);
  const ys = points.map((p) => p.weightKg);
  const spanDays = Math.max(...xs);
  if (spanDays < TREND_MIN_SPAN_DAYS) return null;

  const meanX = xs.reduce((s, x) => s + x, 0) / n;
  const meanY = ys.reduce((s, y) => s + y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - meanX;
    sxx += dx * dx;
    sxy += dx * ((ys[i] ?? 0) - meanY);
  }
  const slopePerDay = sxy / sxx;
  const intercept = meanY - slopePerDay * meanX;
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const residual = (ys[i] ?? 0) - (intercept + slopePerDay * (xs[i] ?? 0));
    sse += residual * residual;
  }
  const df = n - 2;
  const sePerDay = Math.sqrt(sse / df / sxx);
  const slope = slopePerDay * 7;
  const se = sePerDay * 7;
  const half = tCritical95(df) * se;
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    slopeKgPerWeek: r3(slope),
    standardErrorKgPerWeek: r3(se),
    ci95KgPerWeek: { min: r3(slope - half), max: r3(slope + half) },
    n,
    spanDays: Math.round(spanDays * 10) / 10,
  };
}
