import type { BuilderInput, DietProfile, NutritionTargets } from '../src/engine/index.js';

/**
 * Synthetic eval personas (no real people). Grow towards ~150 covering goals, diets, budgets,
 * cuisines and screening constraints (docs/plan/05-ai-architecture.md §6).
 */
export interface MealPersona {
  id: string;
  profile: DietProfile;
  targets: NutritionTargets;
  trainingWeekdays: number[];
}

const targets = (kcal: number, proteinG: number): NutritionTargets => ({
  kcal,
  kcalRange: { min: Math.round(kcal * 0.9), max: Math.round(kcal * 1.1) },
  proteinG,
  carbsG: Math.round((kcal * 0.5) / 4),
  fatG: Math.round((kcal * 0.27) / 9),
  fibreG: 25,
  waterMl: 2_500,
});

const base: DietProfile = {
  dietType: 'vegetarian',
  jain: false,
  allergies: [],
  restrictions: [],
  cuisines: [],
  budget: 'medium',
  mealsPerDay: 4,
  dislikedItemIds: [],
  constraintTags: [],
};

export const MEAL_PERSONAS: MealPersona[] = [
  {
    id: 'veg-north-weight-loss',
    profile: { ...base, cuisines: ['north_indian'] },
    targets: targets(1_550, 85),
    trainingWeekdays: [1, 3, 5],
  },
  {
    id: 'vegan-peanut-allergy-low-budget',
    profile: { ...base, dietType: 'vegan', allergies: ['peanut'], budget: 'low', mealsPerDay: 3 },
    targets: targets(1_900, 80),
    trainingWeekdays: [],
  },
  {
    id: 'jain-gujarati-5-meals',
    profile: { ...base, jain: true, cuisines: ['gujarati'], mealsPerDay: 5 },
    targets: targets(1_700, 70),
    trainingWeekdays: [2, 4],
  },
  {
    id: 'nonveg-south-muscle-gain',
    profile: { ...base, dietType: 'non_vegetarian', cuisines: ['tamil', 'kerala'], mealsPerDay: 6 },
    targets: targets(2_800, 150),
    trainingWeekdays: [1, 2, 4, 5],
  },
  {
    id: 'egg-pregnancy-safe-no-fasting',
    profile: {
      ...base,
      dietType: 'eggetarian',
      constraintTags: ['pregnancy_safe_only', 'no_fasting', 'no_deficit'],
    },
    targets: targets(2_100, 75),
    trainingWeekdays: [],
  },
];

export interface WorkoutPersona {
  id: string;
  builder: BuilderInput;
}

const b: BuilderInput = {
  goal: 'general_fitness',
  experience: 'beginner',
  location: 'home',
  equipment: [],
  daysPerWeek: 3,
  sessionMinutes: 30,
  constraintTags: [],
  intensityCap: 'moderate',
  hardSetsPerMuscle: { min: 6, max: 10 },
};

export const WORKOUT_PERSONAS: WorkoutPersona[] = [
  { id: 'home-beginner-3d', builder: b },
  {
    id: 'gym-intermediate-ppl-5d',
    builder: {
      ...b,
      goal: 'muscle_gain',
      experience: 'intermediate',
      location: 'gym',
      daysPerWeek: 5,
      sessionMinutes: 60,
      intensityCap: 'high',
      hardSetsPerMuscle: { min: 10, max: 16 },
    },
  },
  {
    id: 'knee-injury-gym-4d',
    builder: {
      ...b,
      experience: 'intermediate',
      location: 'gym',
      daysPerWeek: 4,
      sessionMinutes: 45,
      constraintTags: ['no_deep_loaded_knee_flexion', 'no_jumping'],
    },
  },
];
