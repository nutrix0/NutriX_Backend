import type { ActivityLevel, Sex } from './vocab.js';

/**
 * Mifflin-St Jeor resting energy (kcal/day). For "unspecified" sex we use the mean of the
 * male (+5) and female (−161) constants, i.e. −78, and widen the uncertainty band.
 */
export const MSJ_SEX_CONSTANT: Record<Sex, number> = { male: 5, female: -161, unspecified: -78 };

export function bmrMifflinStJeor(p: {
  sex: Sex;
  weightKg: number;
  heightCm: number;
  ageYears: number;
}): number {
  return 10 * p.weightKg + 6.25 * p.heightCm - 5 * p.ageYears + MSJ_SEX_CONSTANT[p.sex];
}

/** Physical activity multipliers applied to BMR (standard FAO/WHO-style bands). */
export const ACTIVITY_FACTORS: Record<ActivityLevel, number> = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
};

export function tdee(bmr: number, activity: ActivityLevel): number {
  return bmr * ACTIVITY_FACTORS[activity];
}

/**
 * Relative error of the maintenance estimate. Independent sources combine in quadrature:
 * - BMR equation: Mifflin-St Jeor is within ±10% of measured RMR for most adults.
 * - Activity factor: self-reported activity is uncertain by about one band (≈ ±8%).
 * - Unspecified sex: the equations differ by 166 kcal, about ±4% of a typical BMR.
 */
export const UNCERTAINTY = { bmr: 0.1, activity: 0.08, unspecifiedSex: 0.04 } as const;

export function maintenanceRelativeError(sex: Sex): number {
  const parts: number[] = [UNCERTAINTY.bmr, UNCERTAINTY.activity];
  if (sex === 'unspecified') parts.push(UNCERTAINTY.unspecifiedSex);
  return Math.sqrt(parts.reduce((sum, e) => sum + e * e, 0));
}

/** Energy in 1 kg of body-weight change (mixed tissue), the standard planning figure. */
export const KCAL_PER_KG = 7700;

export function weeklyChangeKg(dailyKcalDelta: number): number {
  return (dailyKcalDelta * 7) / KCAL_PER_KG;
}

export function dailyKcalForWeeklyChange(kgPerWeek: number): number {
  return (kgPerWeek * KCAL_PER_KG) / 7;
}
