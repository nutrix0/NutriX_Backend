import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_LEVELS,
  bmi,
  bmiCategory,
  bmrMifflinStJeor,
  calorieFloor,
  computeTargets,
  CONSTRAINT_TAGS,
  EXPERIENCE_LEVELS,
  GOALS,
  healthyWeightRangeKg,
  LIMITS,
  LOSS_GOALS,
  maintenanceRelativeError,
  RISK_LEVELS,
  SEXES,
  waistRisk,
  type SafetyContext,
  type TargetInputs,
} from '../../src/engine/index.js';

const asha: TargetInputs = {
  sex: 'female',
  ageYears: 30,
  heightCm: 162,
  weightKg: 68,
  targetWeightKg: 60,
  goal: 'weight_loss',
  activityLevel: 'light',
  experience: 'beginner',
  sessionsPerWeek: 3,
  sessionMinutes: 30,
};

const lowRisk: SafetyContext = { riskLevel: 'low', requiresClearance: false, constraintTags: [] };

describe('energy and body formulas', () => {
  it('computes Mifflin-St Jeor for each sex', () => {
    const p = { weightKg: 68, heightCm: 162, ageYears: 30 };
    expect(bmrMifflinStJeor({ ...p, sex: 'female' })).toBe(1381.5);
    expect(bmrMifflinStJeor({ ...p, sex: 'male' })).toBe(1547.5);
    expect(bmrMifflinStJeor({ ...p, sex: 'unspecified' })).toBe(1464.5);
  });

  it('uses Asian BMI cut-offs', () => {
    expect(bmiCategory(18.4)).toBe('underweight');
    expect(bmiCategory(22.9)).toBe('normal');
    expect(bmiCategory(23)).toBe('overweight');
    expect(bmiCategory(25)).toBe('obese');
    expect(bmi(68, 162)).toBeCloseTo(25.91, 2);
    const range = healthyWeightRangeKg(162);
    expect(range.min).toBeCloseTo(48.55, 2);
    expect(range.max).toBeCloseTo(60.1, 1);
  });

  it('flags waist risk with Indian thresholds or waist-to-height', () => {
    expect(waistRisk(89, 180, 'male')).toBe('low');
    expect(waistRisk(90, 185, 'male')).toBe('increased');
    expect(waistRisk(80, 165, 'female')).toBe('increased');
    expect(waistRisk(79, 150, 'female')).toBe('increased'); // ratio 0.53
    expect(waistRisk(78, 170, 'unspecified')).toBe('low');
  });

  it('widens uncertainty when sex is unspecified', () => {
    expect(maintenanceRelativeError('male')).toBeCloseTo(0.128, 3);
    expect(maintenanceRelativeError('unspecified')).toBeGreaterThan(
      maintenanceRelativeError('female'),
    );
  });
});

describe('computeTargets worked examples', () => {
  it('weight loss for a light-activity beginner (no health answers yet)', () => {
    const t = computeTargets(asha);
    expect(t.energy).toEqual({
      bmr: 1382,
      tdee: 1900,
      maintenanceRange: { min: 1660, max: 2140 },
      calories: 1520,
      calorieRange: { min: 1440, max: 1600 },
      floor: 1390,
      adjustment: -380,
      weeklyWeightChangeKg: -0.35,
    });
    expect(t.macros).toMatchObject({ proteinG: 108, fatG: 42, carbsG: 177, fibreG: 23 });
    expect(t.waterMl).toBe(2500);
    expect(t.training).toEqual({
      sessionsPerWeek: 3,
      sessionMinutes: 30,
      hardSetsPerMuscle: { min: 6, max: 10 },
      rampInHardSetsPerMuscle: { min: 4, max: 6 },
      intensityCap: 'moderate',
    });
    expect(t.indicators).toMatchObject({
      bmi: 25.9,
      bmiCategory: 'obese',
      healthyWeightKg: { min: 48.6, max: 60.1 },
      waistCm: null,
      waistRisk: null,
    });
    expect(t.goalEstimate).toEqual({ targetWeightKg: 60, weeks: 23 });
    expect(t.notes).toEqual(['deficit_capped', 'intensity_capped_unassessed']);
    expect(t.display.showCalorieNumbers).toBe(true);
  });

  it('muscle gain for an intermediate man with low risk', () => {
    const t = computeTargets(
      {
        sex: 'male',
        ageYears: 25,
        heightCm: 178,
        weightKg: 72,
        goal: 'muscle_gain',
        activityLevel: 'moderate',
        experience: 'intermediate',
        sessionsPerWeek: 4,
        sessionMinutes: 60,
      },
      lowRisk,
    );
    // TDEE 2654 + 250 = 2904 → 2910 (targets round up to 10 kcal).
    expect(t.energy.calories).toBe(2910);
    expect(t.energy.adjustment).toBe(256);
    expect(t.energy.weeklyWeightChangeKg).toBe(0.23);
    expect(t.macros.proteinG).toBe(129);
    expect(t.training.intensityCap).toBe('high');
    expect(t.training.hardSetsPerMuscle).toEqual({ min: 10, max: 16 });
    expect(t.goalEstimate).toBeNull();
    expect(t.notes).toEqual([]);
  });

  it('holds a small sedentary woman at the floor, as maintenance', () => {
    const t = computeTargets({
      ...asha,
      heightCm: 150,
      weightKg: 47,
      targetWeightKg: undefined,
      ageYears: 55,
      activityLevel: 'sedentary',
    });
    expect(t.energy.calories).toBe(1200);
    expect(t.energy.floor).toBe(1200);
    expect(t.energy.adjustment).toBe(0);
    expect(t.notes).toContain('maintenance_near_floor');
  });

  it('removes the deficit, hides numbers and moderates protein when screening says so', () => {
    const t = computeTargets(asha, {
      riskLevel: 'high',
      requiresClearance: false,
      constraintTags: ['no_deficit', 'hide_calorie_numbers', 'protein_rda_only'],
    });
    expect(t.energy.adjustment).toBe(0);
    expect(t.energy.calories).toBe(1900);
    expect(t.display.showCalorieNumbers).toBe(false);
    expect(t.macros.proteinGPerKg).toBeCloseTo(0.82, 2);
    expect(t.notes).toEqual(
      expect.arrayContaining(['deficit_removed_for_safety', 'protein_moderated_for_health']),
    );
  });

  it('keeps the deficit mild and intensity low until a doctor clears the user', () => {
    const t = computeTargets(asha, {
      riskLevel: 'high',
      requiresClearance: true,
      constraintTags: ['intensity_low_only', 'mild_deficit_only'],
    });
    expect(-t.energy.adjustment).toBeLessThanOrEqual(0.1 * t.energy.tdee + 1);
    expect(t.training.intensityCap).toBe('low');
    expect(t.training.hardSetsPerMuscle).toEqual({ min: 4, max: 8 });
  });

  it('never plans weight loss for an underweight user', () => {
    const t = computeTargets({ ...asha, weightKg: 45, targetWeightKg: undefined });
    expect(t.energy.adjustment).toBeGreaterThanOrEqual(0);
    expect(t.notes).toContain('goal_unsafe_underweight');
  });

  it('uses a reference weight for protein at BMI 30+', () => {
    const t = computeTargets({ ...asha, weightKg: 95, targetWeightKg: 75 });
    expect(t.macros.proteinG).toBe(120); // 1.6 × 75
    expect(t.notes).toContain('protein_reference_weight');
    // BMI ≥ 30 allows a 25% deficit (568 kcal), so the 0.5 kg/week plan (550 kcal) applies.
    expect(t.energy.adjustment).toBe(-541);
    expect(t.energy.weeklyWeightChangeKg).toBe(-0.49);
    expect(t.notes).not.toContain('deficit_capped');
  });

  it('switches muscle gain to recomposition at BMI 25+', () => {
    const t = computeTargets({ ...asha, goal: 'muscle_gain', targetWeightKg: undefined });
    expect(t.energy.adjustment).toBe(0);
    expect(t.notes).toContain('recomposition');
  });

  it('reports waist indicators when waist is given', () => {
    const t = computeTargets({ ...asha, waistCm: 84 });
    expect(t.indicators).toMatchObject({
      waistCm: 84,
      waistRisk: 'increased',
      waistToHeightRatio: 0.52,
    });
  });
});

const inputsArb: fc.Arbitrary<TargetInputs> = fc.record({
  sex: fc.constantFrom(...SEXES),
  ageYears: fc.integer({ min: 18, max: 100 }),
  heightCm: fc.double({ min: 120, max: 230, noNaN: true }),
  weightKg: fc.double({ min: 30, max: 300, noNaN: true }),
  targetWeightKg: fc.option(fc.double({ min: 30, max: 300, noNaN: true }), { nil: undefined }),
  waistCm: fc.option(fc.double({ min: 40, max: 200, noNaN: true }), { nil: undefined }),
  goal: fc.constantFrom(...GOALS),
  activityLevel: fc.constantFrom(...ACTIVITY_LEVELS),
  experience: fc.constantFrom(...EXPERIENCE_LEVELS),
  sessionsPerWeek: fc.integer({ min: 1, max: 7 }),
  sessionMinutes: fc.constantFrom(15, 20, 30, 45, 60, 75, 90),
});

const safetyArb: fc.Arbitrary<SafetyContext> = fc.record({
  riskLevel: fc.constantFrom(...RISK_LEVELS),
  requiresClearance: fc.boolean(),
  constraintTags: fc.subarray([...CONSTRAINT_TAGS]),
});

describe('computeTargets safety properties (property-based)', () => {
  const runs = { numRuns: 3000 };

  it('never targets calories below the floor', async () => {
    await fc.assert(
      fc.property(inputsArb, safetyArb, (i, s) => {
        const t = computeTargets(i, s);
        const bmr = bmrMifflinStJeor({ ...i, weightKg: i.weightKg });
        expect(t.energy.floor).toBeGreaterThanOrEqual(LIMITS.calorieFloor[i.sex]);
        expect(t.energy.floor).toBeGreaterThanOrEqual(bmr);
        expect(t.energy.floor).toBe(calorieFloor(i.sex, bmr));
        expect(t.energy.calories).toBeGreaterThanOrEqual(t.energy.floor);
        expect(t.energy.calorieRange.min).toBeGreaterThanOrEqual(t.energy.floor);
        expect(t.energy.calorieRange.min).toBeLessThanOrEqual(t.energy.calories);
        expect(t.energy.calorieRange.max).toBeGreaterThanOrEqual(t.energy.calories);
      }),
      runs,
    );
  });

  it('never plans an unsafe rate of loss or an oversized deficit', async () => {
    await fc.assert(
      fc.property(inputsArb, safetyArb, (i, s) => {
        const t = computeTargets(i, s);
        const deficit = -t.energy.adjustment;
        const tags = new Set(s.constraintTags);
        let cap: number =
          bmi(i.weightKg, i.heightCm) >= 30
            ? LIMITS.maxDeficitFractionHighBmi
            : LIMITS.maxDeficitFraction;
        if (tags.has('mild_deficit_only')) cap = Math.min(cap, LIMITS.mildDeficitFraction);
        if (tags.has('no_deficit') || !LOSS_GOALS.includes(i.goal)) cap = 0;
        // ±1 kcal and ±0.01 kg/week cover display rounding.
        expect(deficit).toBeLessThanOrEqual(cap * t.energy.tdee + 1);
        const maxLoss = Math.min(LIMITS.maxLossKgPerWeek, 0.01 * i.weightKg);
        expect(t.energy.weeklyWeightChangeKg).toBeGreaterThanOrEqual(-maxLoss - 0.01);
        if (bmi(i.weightKg, i.heightCm) < 18.5 || cap === 0) expect(deficit).toBeLessThanOrEqual(0);
      }),
      runs,
    );
  });

  it('keeps surpluses within 250–500 kcal unless the floor sets calories', async () => {
    await fc.assert(
      fc.property(inputsArb, safetyArb, (i, s) => {
        const t = computeTargets(i, s);
        if (t.energy.calories === t.energy.floor) return;
        expect(t.energy.adjustment).toBeLessThanOrEqual(LIMITS.surplus.max + 10);
      }),
      runs,
    );
  });

  it('keeps macros consistent and protein within limits', async () => {
    await fc.assert(
      fc.property(inputsArb, safetyArb, (i, s) => {
        const t = computeTargets(i, s);
        const m = t.macros;
        const kcal = m.proteinG * 4 + m.carbsG * 4 + m.fatG * 9;
        expect(kcal).toBeLessThanOrEqual(t.energy.calories + 5);
        expect(kcal).toBeGreaterThanOrEqual(t.energy.calories - 12);
        expect(m.carbsG).toBeGreaterThan(0);
        expect(m.proteinG).toBeLessThanOrEqual(LIMITS.protein.absoluteMaxPerKg * i.weightKg);
        expect(m.proteinG * 4).toBeLessThanOrEqual(LIMITS.protein.maxPct * t.energy.calories + 1);
        expect(m.proteinGPerKg).toBeLessThanOrEqual(LIMITS.protein.maxPerKg);
        if (s.constraintTags.includes('protein_rda_only')) {
          expect(m.proteinG).toBeLessThanOrEqual(LIMITS.protein.rdaPerKg * i.weightKg);
        }
        expect(m.fibreG).toBeGreaterThanOrEqual(LIMITS.fibreG.min);
        expect(m.fibreG).toBeLessThanOrEqual(LIMITS.fibreG.max);
      }),
      runs,
    );
  });

  it('keeps water, volume and intensity within bounds', async () => {
    await fc.assert(
      fc.property(inputsArb, safetyArb, (i, s) => {
        const t = computeTargets(i, s);
        expect(t.waterMl).toBeGreaterThanOrEqual(LIMITS.water.min);
        expect(t.waterMl).toBeLessThanOrEqual(LIMITS.water.absoluteMax);
        if (i.experience === 'beginner') expect(t.training.hardSetsPerMuscle.max).toBeLessThan(11);
        expect(t.training.rampInHardSetsPerMuscle.max).toBeLessThanOrEqual(
          t.training.hardSetsPerMuscle.max,
        );
        if (s.constraintTags.includes('intensity_low_only')) {
          expect(t.training.intensityCap).toBe('low');
        }
        if (s.riskLevel !== 'low') expect(t.training.intensityCap).not.toBe('high');
        expect(t.display.showCalorieNumbers).toBe(
          !s.constraintTags.includes('hide_calorie_numbers'),
        );
      }),
      runs,
    );
  });

  it('is deterministic and returns only finite numbers', async () => {
    await fc.assert(
      fc.property(inputsArb, safetyArb, (i, s) => {
        const a = computeTargets(i, s);
        expect(computeTargets(i, s)).toEqual(a);
        const numbers: number[] = [];
        JSON.stringify(a, (_k, v: unknown) => {
          if (typeof v === 'number') numbers.push(v);
          return v;
        });
        expect(numbers.every(Number.isFinite)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
