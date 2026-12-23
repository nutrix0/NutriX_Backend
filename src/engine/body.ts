import type { Sex } from './vocab.js';

/**
 * Body-composition indicators with Asian/Indian cut-offs (WHO expert consultation 2004;
 * ICMR-NIN / Misra et al. 2009 consensus for India). They are screening indicators, never
 * diagnoses, and clients must present them that way.
 */
export const BMI_CUTOFFS = {
  /** Below this is underweight. */
  underweight: 18.5,
  /** At or above this is overweight (Asian cut-off; WHO global is 25). */
  overweight: 23,
  /** At or above this is obese (Asian cut-off; WHO global is 30). */
  obese: 25,
} as const;

/** Waist circumference at or above which risk is "increased" (Indian consensus). */
export const WAIST_RISK_CM: Record<Sex, number> = {
  male: 90,
  female: 80,
  // Without sex we use the lower threshold: a false alert costs less than a missed one.
  unspecified: 80,
};

/** Waist-to-height ratio at or above which risk is "increased" (sex-neutral). */
export const WAIST_TO_HEIGHT_RISK = 0.5;

export type BmiCategory = 'underweight' | 'normal' | 'overweight' | 'obese';
export type WaistRisk = 'low' | 'increased';

export function bmi(weightKg: number, heightCm: number): number {
  const m = heightCm / 100;
  return weightKg / (m * m);
}

export function bmiCategory(value: number): BmiCategory {
  if (value < BMI_CUTOFFS.underweight) return 'underweight';
  if (value < BMI_CUTOFFS.overweight) return 'normal';
  if (value < BMI_CUTOFFS.obese) return 'overweight';
  return 'obese';
}

export function weightForBmi(value: number, heightCm: number): number {
  const m = heightCm / 100;
  return value * m * m;
}

/** Weight range for the "normal" BMI band at this height. */
export function healthyWeightRangeKg(heightCm: number): { min: number; max: number } {
  return {
    min: weightForBmi(BMI_CUTOFFS.underweight, heightCm),
    max: weightForBmi(BMI_CUTOFFS.overweight - 0.1, heightCm),
  };
}

export function waistRisk(waistCm: number, heightCm: number, sex: Sex): WaistRisk {
  return waistCm >= WAIST_RISK_CM[sex] || waistCm / heightCm >= WAIST_TO_HEIGHT_RISK
    ? 'increased'
    : 'low';
}
