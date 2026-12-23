import {
  bmi as bmiOf,
  BMI_CUTOFFS,
  bmiCategory,
  healthyWeightRangeKg,
  waistRisk,
  weightForBmi,
  type BmiCategory,
  type WaistRisk,
} from './body.js';
import {
  bmrMifflinStJeor,
  dailyKcalForWeeklyChange,
  maintenanceRelativeError,
  tdee as tdeeOf,
  weeklyChangeKg,
} from './energy.js';
import {
  LOSS_GOALS,
  type ActivityLevel,
  type ConstraintTag,
  type Experience,
  type Goal,
  type RiskLevel,
  type Sex,
} from './vocab.js';

/** Bump on any change to the numbers below; it's stored with every saved target. */
export const ENGINE_VERSION = '1.0.0';

export interface TargetInputs {
  sex: Sex;
  ageYears: number;
  heightCm: number;
  weightKg: number;
  targetWeightKg?: number | undefined;
  waistCm?: number | undefined;
  goal: Goal;
  activityLevel: ActivityLevel;
  experience: Experience;
  sessionsPerWeek: number;
  sessionMinutes: number;
}

export interface SafetyContext {
  riskLevel: RiskLevel;
  requiresClearance: boolean;
  constraintTags: readonly ConstraintTag[];
}

export const NO_SAFETY_DATA: SafetyContext = {
  riskLevel: 'unassessed',
  requiresClearance: false,
  constraintTags: [],
};

export type IntensityCap = 'low' | 'moderate' | 'high';

export const NOTE_CODES = [
  'calorie_floor_applied',
  'maintenance_near_floor',
  'deficit_capped',
  'deficit_limited_mild',
  'deficit_removed_for_safety',
  'goal_unsafe_underweight',
  'recomposition',
  'protein_reference_weight',
  'protein_moderated_for_health',
  'carbs_below_minimum',
  'fluid_guidance_from_doctor',
  'sex_unspecified_wider_range',
  'consider_rest_days',
  'intensity_low_until_cleared',
  'intensity_capped_unassessed',
] as const;
export type NoteCode = (typeof NOTE_CODES)[number];

export interface Targets {
  engineVersion: string;
  energy: {
    bmr: number;
    tdee: number;
    /** Typical error band of the maintenance estimate. */
    maintenanceRange: { min: number; max: number };
    calories: number;
    /** Day-to-day intake window around the target; never below the floor. */
    calorieRange: { min: number; max: number };
    floor: number;
    /** calories − tdee (negative = deficit). */
    adjustment: number;
    weeklyWeightChangeKg: number;
  };
  macros: {
    proteinG: number;
    proteinGPerKg: number;
    carbsG: number;
    fatG: number;
    fibreG: number;
    split: { proteinPct: number; carbsPct: number; fatPct: number };
  };
  waterMl: number;
  training: {
    sessionsPerWeek: number;
    sessionMinutes: number;
    hardSetsPerMuscle: { min: number; max: number };
    /** Lower volume for the first week of a new programme. */
    rampInHardSetsPerMuscle: { min: number; max: number };
    intensityCap: IntensityCap;
  };
  indicators: {
    bmi: number;
    bmiCategory: BmiCategory;
    healthyWeightKg: { min: number; max: number };
    waistCm: number | null;
    waistRisk: WaistRisk | null;
    waistToHeightRatio: number | null;
  };
  goalEstimate: { targetWeightKg: number; weeks: number } | null;
  display: { showCalorieNumbers: boolean };
  notes: NoteCode[];
}

/** Hard limits from docs/plan/06 §1.3. Tests check that no input can break them. */
export const LIMITS = {
  calorieFloor: { male: 1500, female: 1200, unspecified: 1350 } satisfies Record<Sex, number>,
  maxDeficitFraction: 0.2,
  maxDeficitFractionHighBmi: 0.25,
  highBmiForDeficit: 30,
  mildDeficitFraction: 0.1,
  maxLossKgPerWeek: 0.75,
  maxLossFractionOfWeightPerWeek: 0.01,
  surplus: { min: 250, max: 500 },
  protein: { minPerKg: 1.2, maxPerKg: 2.0, absoluteMaxPerKg: 2.2, rdaPerKg: 0.83, maxPct: 0.35 },
  fatFraction: { default: 0.25, min: 0.2 },
  minCarbsG: 130,
  fibrePer1000Kcal: 15,
  fibreG: { min: 20, max: 40 },
  water: { mlPerKg: 35, min: 2000, max: 4000, mlPerExerciseHour: 500, absoluteMax: 4500 },
} as const;

/** Planned loss rate before caps, kg/week. */
const DESIRED_LOSS_KG_PER_WEEK: Partial<Record<Goal, number>> = { weight_loss: 0.5, fat_loss: 0.4 };
const SURPLUS_KCAL: Partial<Record<Goal, number>> = { muscle_gain: 250, weight_gain: 400 };

/** g per kg of reference body weight. All within LIMITS.protein. */
const PROTEIN_PER_KG: Record<Goal, number> = {
  weight_loss: 1.6,
  fat_loss: 1.8,
  muscle_gain: 1.8,
  strength: 1.8,
  weight_gain: 1.6,
  endurance: 1.4,
  general_fitness: 1.2,
  mobility: 1.2,
};

/** Weekly hard sets per muscle group (beginner ≤ 10 per doc 06). */
const SETS_BY_EXPERIENCE: Record<Experience, { min: number; max: number }> = {
  beginner: { min: 6, max: 10 },
  intermediate: { min: 10, max: 16 },
  advanced: { min: 12, max: 20 },
};
const LOW_INTENSITY_SETS = { min: 4, max: 8 };
const RAMP_IN_FACTOR = 0.6;

const round = (n: number, step = 1) => Math.round(n / step) * step;
const ceilTo = (n: number, step: number) => Math.ceil(n / step) * step;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function calorieFloor(sex: Sex, bmr: number): number {
  return ceilTo(Math.max(bmr, LIMITS.calorieFloor[sex]), 10);
}

/** Deterministic daily targets. Pure: the same inputs always give the same output. */
export function computeTargets(
  inputs: TargetInputs,
  safety: SafetyContext = NO_SAFETY_DATA,
): Targets {
  const notes = new Set<NoteCode>();
  const tags = new Set(safety.constraintTags);
  const { sex, weightKg, heightCm, goal } = inputs;

  const bmiValue = bmiOf(weightKg, heightCm);
  const bmr = bmrMifflinStJeor({ sex, weightKg, heightCm, ageYears: inputs.ageYears });
  const tdee = tdeeOf(bmr, inputs.activityLevel);
  const floor = calorieFloor(sex, bmr);
  const isLoss = LOSS_GOALS.includes(goal);

  // ---- Energy ----
  let target = tdee;
  if (isLoss) {
    if (bmiValue < BMI_CUTOFFS.underweight) {
      // Validation blocks this goal; the engine stays safe even if it's reached.
      notes.add('goal_unsafe_underweight');
    } else if (tags.has('no_deficit')) {
      notes.add('deficit_removed_for_safety');
    } else {
      let fractionCap: number =
        bmiValue >= LIMITS.highBmiForDeficit
          ? LIMITS.maxDeficitFractionHighBmi
          : LIMITS.maxDeficitFraction;
      if (tags.has('mild_deficit_only')) {
        fractionCap = Math.min(fractionCap, LIMITS.mildDeficitFraction);
        notes.add('deficit_limited_mild');
      }
      const rateCap = Math.min(
        LIMITS.maxLossKgPerWeek,
        LIMITS.maxLossFractionOfWeightPerWeek * weightKg,
      );
      const desired = Math.min(DESIRED_LOSS_KG_PER_WEEK[goal] ?? 0.5, rateCap);
      const desiredDeficit = dailyKcalForWeeklyChange(desired);
      const deficit = Math.min(desiredDeficit, fractionCap * tdee);
      if (deficit < desiredDeficit) notes.add('deficit_capped');
      target = tdee - deficit;
    }
  } else {
    let surplus = SURPLUS_KCAL[goal] ?? 0;
    if (goal === 'muscle_gain' && bmiValue >= BMI_CUTOFFS.obese) {
      surplus = 0;
      notes.add('recomposition');
    }
    if (surplus > 0) surplus = clamp(surplus, LIMITS.surplus.min, LIMITS.surplus.max);
    target = tdee + surplus;
  }

  // Always round up: rounding must never create a deficit or deepen one past a cap.
  let calories = ceilTo(target, 10);
  if (calories < floor) {
    calories = floor;
    notes.add(floor > tdee ? 'maintenance_near_floor' : 'calorie_floor_applied');
  }
  let adjustment = round(calories - tdee);
  // When the floor sits above maintenance for a loss goal the plan is maintenance; the small
  // apparent surplus is well inside the estimate's error band.
  if (isLoss && adjustment > 0) adjustment = 0;
  const weeklyWeightChangeKg = round2(weeklyChangeKg(adjustment));

  const relErr = maintenanceRelativeError(sex);
  if (sex === 'unspecified') notes.add('sex_unspecified_wider_range');
  const maintenanceRange = {
    min: round(tdee * (1 - relErr), 10),
    max: round(tdee * (1 + relErr), 10),
  };
  const calorieRange = {
    min: Math.max(floor, round(calories * 0.95, 10)),
    max: round(calories * 1.05, 10),
  };

  // ---- Macros ----
  let referenceWeight = weightKg;
  if (bmiValue >= LIMITS.highBmiForDeficit) {
    const healthyMin = weightForBmi(BMI_CUTOFFS.underweight, heightCm);
    referenceWeight =
      inputs.targetWeightKg !== undefined && inputs.targetWeightKg >= healthyMin
        ? Math.min(inputs.targetWeightKg, weightKg)
        : weightForBmi(BMI_CUTOFFS.overweight, heightCm);
    notes.add('protein_reference_weight');
  }
  let proteinPerKg = PROTEIN_PER_KG[goal];
  if (tags.has('protein_rda_only')) {
    proteinPerKg = LIMITS.protein.rdaPerKg;
    notes.add('protein_moderated_for_health');
  }
  let proteinG = proteinPerKg * referenceWeight;
  proteinG = Math.min(
    proteinG,
    LIMITS.protein.absoluteMaxPerKg * weightKg,
    (LIMITS.protein.maxPct * calories) / 4,
  );
  proteinG = Math.floor(proteinG);

  const carbsFor = (fatFraction: number) => {
    const fatG = Math.round((calories * fatFraction) / 9);
    return { fatG, carbsG: Math.floor((calories - proteinG * 4 - fatG * 9) / 4) };
  };
  let { fatG, carbsG } = carbsFor(LIMITS.fatFraction.default);
  if (carbsG < LIMITS.minCarbsG) {
    ({ fatG, carbsG } = carbsFor(LIMITS.fatFraction.min));
    if (carbsG < LIMITS.minCarbsG) notes.add('carbs_below_minimum');
  }
  const fibreG = clamp(
    round((calories / 1000) * LIMITS.fibrePer1000Kcal),
    LIMITS.fibreG.min,
    LIMITS.fibreG.max,
  );
  const macroKcal = proteinG * 4 + carbsG * 4 + fatG * 9;
  const pct = (kcal: number) => Math.round((kcal / macroKcal) * 100);

  // ---- Water ----
  const exerciseMlPerDay =
    (inputs.sessionsPerWeek * inputs.sessionMinutes * LIMITS.water.mlPerExerciseHour) / 60 / 7;
  const waterMl = round(
    Math.min(
      clamp(weightKg * LIMITS.water.mlPerKg, LIMITS.water.min, LIMITS.water.max) + exerciseMlPerDay,
      LIMITS.water.absoluteMax,
    ),
    50,
  );
  if (tags.has('fluid_guidance_from_doctor')) notes.add('fluid_guidance_from_doctor');

  // ---- Training ----
  let intensityCap: IntensityCap;
  if (tags.has('intensity_low_only')) {
    intensityCap = 'low';
    notes.add('intensity_low_until_cleared');
  } else if (
    tags.has('intensity_moderate_max') ||
    safety.riskLevel !== 'low' ||
    inputs.experience === 'beginner'
  ) {
    intensityCap = 'moderate';
    if (safety.riskLevel === 'unassessed') notes.add('intensity_capped_unassessed');
  } else {
    intensityCap = 'high';
  }
  const sets = intensityCap === 'low' ? LOW_INTENSITY_SETS : SETS_BY_EXPERIENCE[inputs.experience];
  if (inputs.experience === 'beginner' && inputs.sessionsPerWeek > 5) {
    notes.add('consider_rest_days');
  }

  // ---- Indicators ----
  const healthy = healthyWeightRangeKg(heightCm);
  const waist = inputs.waistCm ?? null;

  // ---- Goal estimate ----
  let goalEstimate: Targets['goalEstimate'] = null;
  if (inputs.targetWeightKg !== undefined && weeklyWeightChangeKg !== 0) {
    const toGo = inputs.targetWeightKg - weightKg;
    if (Math.sign(toGo) === Math.sign(weeklyWeightChangeKg)) {
      goalEstimate = {
        targetWeightKg: inputs.targetWeightKg,
        weeks: Math.ceil(toGo / weeklyWeightChangeKg),
      };
    }
  }

  return {
    engineVersion: ENGINE_VERSION,
    energy: {
      bmr: round(bmr),
      tdee: round(tdee),
      maintenanceRange,
      calories,
      calorieRange,
      floor,
      adjustment,
      weeklyWeightChangeKg,
    },
    macros: {
      proteinG,
      proteinGPerKg: round2(proteinG / weightKg),
      carbsG,
      fatG,
      fibreG,
      split: { proteinPct: pct(proteinG * 4), carbsPct: pct(carbsG * 4), fatPct: pct(fatG * 9) },
    },
    waterMl,
    training: {
      sessionsPerWeek: inputs.sessionsPerWeek,
      sessionMinutes: inputs.sessionMinutes,
      hardSetsPerMuscle: sets,
      rampInHardSetsPerMuscle: {
        min: Math.max(2, Math.round(sets.min * RAMP_IN_FACTOR)),
        max: Math.max(3, Math.round(sets.max * RAMP_IN_FACTOR)),
      },
      intensityCap,
    },
    indicators: {
      bmi: round1(bmiValue),
      bmiCategory: bmiCategory(bmiValue),
      healthyWeightKg: { min: round1(healthy.min), max: round1(healthy.max) },
      waistCm: waist,
      waistRisk: waist === null ? null : waistRisk(waist, heightCm, sex),
      waistToHeightRatio: waist === null ? null : round2(waist / heightCm),
    },
    goalEstimate,
    display: { showCalorieNumbers: !tags.has('hide_calorie_numbers') },
    notes: NOTE_CODES.filter((c) => notes.has(c)),
  };
}
