/**
 * A day's logged intake: totals with an uncertainty band, and progress against targets.
 */
import {
  combinedUncertaintyPct,
  forGrams,
  roundNutrients,
  sumNutrients,
  type Nutrients,
} from './nutrients.js';
import type { LibraryItem, NutritionTargets } from './types.js';

export interface LoggedNutrients {
  nutrients: Nutrients;
  /** ± percent on energy for this entry (quick-add entries are typically 25%). */
  uncertaintyPct: number;
}

/** Uncertainty used for quick-add entries typed in by the user. */
export const QUICK_ADD_UNCERTAINTY_PCT = 25;

export interface DayTotals {
  totals: Nutrients;
  uncertaintyPct: number;
  /** Energy band implied by the uncertainty ("≈ 1,840 kcal ± 9%"). */
  kcalRange: { min: number; max: number };
  entries: number;
}

/** Nutrients and uncertainty for `grams` of a library item, to snapshot into a log entry. */
export function entryFor(item: LibraryItem, grams: number): LoggedNutrients {
  return {
    nutrients: roundNutrients(forGrams(item.per100g, grams)),
    uncertaintyPct: item.uncertaintyPct,
  };
}

export function dayTotals(entries: readonly LoggedNutrients[]): DayTotals {
  const totals = roundNutrients(sumNutrients(entries.map((e) => e.nutrients)));
  const uncertaintyPct = combinedUncertaintyPct(
    entries.map((e) => ({ kcal: e.nutrients.kcal, uncertaintyPct: e.uncertaintyPct })),
  );
  const band = (totals.kcal * uncertaintyPct) / 100;
  return {
    totals,
    uncertaintyPct,
    kcalRange: { min: Math.round(totals.kcal - band), max: Math.round(totals.kcal + band) },
    entries: entries.length,
  };
}

export interface NutrientProgress {
  consumed: number;
  target: number;
  /** target − consumed, never below 0. */
  remaining: number;
  /** consumed / target × 100, rounded. */
  pct: number;
}

export type DayProgress = Record<
  'kcal' | 'proteinG' | 'carbsG' | 'fatG' | 'fibreG',
  NutrientProgress
>;

export function dayProgress(
  totals: Nutrients,
  targets: Pick<NutritionTargets, 'kcal' | 'proteinG' | 'carbsG' | 'fatG' | 'fibreG'>,
): DayProgress {
  const one = (consumed: number, target: number, decimals: number): NutrientProgress => {
    const f = 10 ** decimals;
    return {
      consumed: Math.round(consumed * f) / f,
      target,
      remaining: Math.max(0, Math.round((target - consumed) * f) / f),
      pct: target > 0 ? Math.round((consumed / target) * 100) : 0,
    };
  };
  return {
    kcal: one(totals.kcal, targets.kcal, 0),
    proteinG: one(totals.proteinG, targets.proteinG, 1),
    carbsG: one(totals.carbsG, targets.carbsG, 1),
    fatG: one(totals.fatG, targets.fatG, 1),
    fibreG: one(totals.fibreG, targets.fibreG, 1),
  };
}
