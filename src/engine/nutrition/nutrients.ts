/**
 * Nutrient arithmetic. All values per stated quantity; energy in kcal, macros in grams, sodium in mg.
 */

export const NUTRIENT_KEYS = [
  'kcal',
  'proteinG',
  'carbsG',
  'fatG',
  'fibreG',
  'sugarG',
  'sodiumMg',
] as const;
export type NutrientKey = (typeof NUTRIENT_KEYS)[number];
export type Nutrients = Record<NutrientKey, number>;

export const ZERO: Readonly<Nutrients> = Object.freeze({
  kcal: 0,
  proteinG: 0,
  carbsG: 0,
  fatG: 0,
  fibreG: 0,
  sugarG: 0,
  sodiumMg: 0,
});

export function addNutrients(a: Nutrients, b: Nutrients): Nutrients {
  const out = { ...a };
  for (const k of NUTRIENT_KEYS) out[k] = a[k] + b[k];
  return out;
}

export function scaleNutrients(n: Nutrients, factor: number): Nutrients {
  const out = { ...n };
  for (const k of NUTRIENT_KEYS) out[k] = n[k] * factor;
  return out;
}

export function sumNutrients(list: readonly Nutrients[]): Nutrients {
  return list.reduce<Nutrients>((acc, n) => addNutrients(acc, n), { ...ZERO });
}

/** Nutrients in `grams` of a food given its per-100 g values. */
export const forGrams = (per100g: Nutrients, grams: number): Nutrients =>
  scaleNutrients(per100g, grams / 100);

/** Display rounding: kcal and sodium to whole numbers, grams to one decimal. */
export function roundNutrients(n: Nutrients): Nutrients {
  const out = { ...n };
  for (const k of NUTRIENT_KEYS) {
    out[k] = k === 'kcal' || k === 'sodiumMg' ? Math.round(n[k]) : Math.round(n[k] * 10) / 10;
  }
  return out;
}

/**
 * Uncertainty of a sum of independent estimates, as a percentage of the total energy:
 * errors add in quadrature (√Σ(kcalᵢ·uᵢ)²) and the result is relative to Σkcalᵢ.
 */
export function combinedUncertaintyPct(
  parts: readonly { kcal: number; uncertaintyPct: number }[],
): number {
  const total = parts.reduce((s, p) => s + p.kcal, 0);
  if (total <= 0) return 0;
  const variance = parts.reduce((s, p) => s + (p.kcal * p.uncertaintyPct) ** 2, 0);
  return Math.round(Math.sqrt(variance) / total);
}

/** Energy from macros (Atwater 4/4/9; fibre counted at 2 kcal/g). Used for consistency checks. */
export const atwaterKcal = (
  n: Pick<Nutrients, 'proteinG' | 'carbsG' | 'fatG' | 'fibreG'>,
): number => n.proteinG * 4 + Math.max(0, n.carbsG - n.fibreG) * 4 + n.fibreG * 2 + n.fatG * 9;
