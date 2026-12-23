import { z } from 'zod';
import type { LocalizedText } from '../../core/http/locale.js';
import { bmi, BMI_CUTOFFS, weightForBmi } from '../../engine/body.js';
import {
  ACTIVITY_LEVELS,
  EXPERIENCE_LEVELS,
  GOALS,
  LOSS_GOALS,
  SEXES,
} from '../../engine/vocab.js';

export { ACTIVITY_LEVELS, EXPERIENCE_LEVELS, GOALS } from '../../engine/vocab.js';
export const DAILY_ACTIVITY = ['desk', 'standing', 'manual_labour', 'mixed'] as const;
export const WORKOUT_LOCATIONS = ['gym', 'home', 'both'] as const;
export const SESSION_MINUTES = [15, 20, 30, 45, 60, 75, 90] as const;
export const EQUIPMENT = [
  'none',
  'dumbbells',
  'barbell',
  'kettlebell',
  'resistance_bands',
  'pullup_bar',
  'bench',
  'yoga_mat',
  'skipping_rope',
  'treadmill',
  'stationary_bike',
  'full_gym',
] as const;
export const DIET_TYPES = ['vegetarian', 'eggetarian', 'non_vegetarian', 'vegan'] as const;
export const ALLERGENS = [
  'milk',
  'gluten',
  'peanut',
  'tree_nut',
  'soy',
  'egg',
  'fish',
  'shellfish',
  'sesame',
  'mustard',
] as const;
export const DIET_RESTRICTIONS = [
  'no_onion_garlic',
  'no_beef',
  'no_pork',
  'halal_only',
  'lactose_free',
  'gluten_free',
  'low_salt',
  'no_mushroom',
] as const;
export const CUISINES = [
  'north_indian',
  'south_indian',
  'punjabi',
  'gujarati',
  'maharashtrian',
  'bengali',
  'rajasthani',
  'kerala',
  'tamil',
  'andhra_telangana',
  'kashmiri',
  'goan',
  'northeast',
  'bihari',
  'odia',
  'continental',
] as const;
export const BUDGETS = ['low', 'medium', 'high'] as const;
/** ISO 3166-2:IN state and union territory codes (without the IN- prefix). */
export const INDIAN_REGIONS = [
  'AN',
  'AP',
  'AR',
  'AS',
  'BR',
  'CH',
  'CG',
  'DH',
  'DL',
  'GA',
  'GJ',
  'HR',
  'HP',
  'JK',
  'JH',
  'KA',
  'KL',
  'LA',
  'LD',
  'MP',
  'MH',
  'MN',
  'ML',
  'MZ',
  'NL',
  'OD',
  'PY',
  'PB',
  'RJ',
  'SK',
  'TN',
  'TS',
  'TR',
  'UP',
  'UK',
  'WB',
] as const;

const uniqueArray = <T extends z.ZodType>(item: T, max: number) =>
  z
    .array(item)
    .max(max)
    .refine((arr) => new Set(arr).size === arr.length, 'must not contain duplicates');

export const BasicsStep = z
  .object({
    displayName: z.string().trim().min(1).max(50),
    /** Biological sex for calorie equations; separate from gender identity. */
    sexForCalc: z.enum(SEXES),
    gender: z.string().trim().max(30).optional(),
  })
  .strict()
  .meta({
    id: 'OnboardingBasics',
    example: { displayName: 'Asha', sexForCalc: 'female' },
  });

export const BodyStep = z
  .object({
    heightCm: z.number().min(120).max(230),
    currentWeightKg: z.number().min(30).max(300),
    /** Optional; measured at the navel. Used only for the waist-risk indicator. */
    waistCm: z.number().min(40).max(200).optional(),
  })
  .strict()
  .meta({
    id: 'OnboardingBody',
    example: { heightCm: 162, currentWeightKg: 68, waistCm: 84 },
  });

export const GoalStep = z
  .object({
    goal: z.enum(GOALS),
    targetWeightKg: z.number().min(30).max(300).optional(),
  })
  .strict()
  .meta({
    id: 'OnboardingGoal',
    example: { goal: 'weight_loss', targetWeightKg: 60 },
  });

export const ActivityStep = z
  .object({
    activityLevel: z.enum(ACTIVITY_LEVELS),
    experience: z.enum(EXPERIENCE_LEVELS),
    dailyActivity: z.enum(DAILY_ACTIVITY).optional(),
  })
  .strict()
  .meta({
    id: 'OnboardingActivity',
    example: { activityLevel: 'light', experience: 'beginner', dailyActivity: 'desk' },
  });

export const WorkoutStep = z
  .object({
    location: z.enum(WORKOUT_LOCATIONS),
    daysPerWeek: z.number().int().min(1).max(7),
    /** 0 = Sunday … 6 = Saturday. */
    preferredDays: uniqueArray(z.number().int().min(0).max(6), 7).optional(),
    sessionMinutes: z.union(SESSION_MINUTES.map((m) => z.literal(m))),
    equipment: uniqueArray(z.enum(EQUIPMENT), EQUIPMENT.length).default([]),
  })
  .strict()
  .refine((w) => !w.preferredDays || w.preferredDays.length === w.daysPerWeek, {
    error: 'preferredDays must list exactly daysPerWeek days',
    path: ['preferredDays'],
  })
  .meta({
    id: 'OnboardingWorkout',
    example: {
      location: 'home',
      daysPerWeek: 3,
      preferredDays: [1, 3, 5],
      sessionMinutes: 30,
      equipment: ['yoga_mat', 'dumbbells'],
    },
  });

export const DietStep = z
  .object({
    type: z.enum(DIET_TYPES),
    jainFriendly: z.boolean().default(false),
    allergies: uniqueArray(z.enum(ALLERGENS), ALLERGENS.length).default([]),
    restrictions: uniqueArray(z.enum(DIET_RESTRICTIONS), DIET_RESTRICTIONS.length).default([]),
    cuisines: uniqueArray(z.enum(CUISINES), CUISINES.length).default([]),
    mealsPerDay: z.number().int().min(3).max(6),
    budget: z.enum(BUDGETS),
    monthlyFoodBudgetInr: z.number().int().min(500).max(200_000).optional(),
    region: z.enum(INDIAN_REGIONS).optional(),
  })
  .strict()
  .meta({
    id: 'OnboardingDiet',
    example: {
      type: 'vegetarian',
      jainFriendly: false,
      allergies: ['peanut'],
      restrictions: [],
      cuisines: ['south_indian', 'north_indian'],
      mealsPerDay: 4,
      budget: 'medium',
      monthlyFoodBudgetInr: 6000,
      region: 'KA',
    },
  });

export const LifestyleStep = z
  .object({
    sleepHours: z.number().min(3).max(14).optional(),
    stressLevel: z.number().int().min(1).max(5).optional(),
    waterLitresBaseline: z.number().min(0).max(8).optional(),
  })
  .strict()
  .meta({
    id: 'OnboardingLifestyle',
    example: { sleepHours: 7, stressLevel: 3, waterLitresBaseline: 2 },
  });

export const STEP_SCHEMAS = {
  basics: BasicsStep,
  body: BodyStep,
  goal: GoalStep,
  activity: ActivityStep,
  workout: WorkoutStep,
  diet: DietStep,
  lifestyle: LifestyleStep,
} as const;

export type StepId = keyof typeof STEP_SCHEMAS;
export const STEP_IDS = Object.keys(STEP_SCHEMAS) as StepId[];

export interface StepDefinition {
  id: StepId;
  required: boolean;
  title: LocalizedText;
  why: LocalizedText;
}

export const ONBOARDING_VERSION = 1;

/** Order shown to users. `why` explains to the user why the data is needed (DPDP notice). */
export const ONBOARDING_STEPS: StepDefinition[] = [
  {
    id: 'basics',
    required: true,
    title: { en: 'About you', hi: 'आपके बारे में' },
    why: {
      en: 'Your name personalises the app. Sex is used only in calorie calculations.',
      hi: 'आपका नाम ऐप को व्यक्तिगत बनाता है। लिंग का उपयोग केवल कैलोरी गणना में होता है।',
    },
  },
  {
    id: 'body',
    required: true,
    title: { en: 'Height and weight', hi: 'लंबाई और वज़न' },
    why: {
      en: 'Needed to calculate your energy needs and track progress.',
      hi: 'आपकी ऊर्जा ज़रूरतों की गणना और प्रगति ट्रैक करने के लिए ज़रूरी।',
    },
  },
  {
    id: 'goal',
    required: true,
    title: { en: 'Your goal', hi: 'आपका लक्ष्य' },
    why: {
      en: 'Your plan is built around this goal.',
      hi: 'आपकी योजना इसी लक्ष्य के आधार पर बनती है।',
    },
  },
  {
    id: 'activity',
    required: true,
    title: { en: 'Activity and experience', hi: 'गतिविधि और अनुभव' },
    why: {
      en: 'Sets your calorie needs and how hard workouts start.',
      hi: 'इससे आपकी कैलोरी ज़रूरत और वर्कआउट की शुरुआती कठिनाई तय होती है।',
    },
  },
  {
    id: 'workout',
    required: true,
    title: { en: 'Workout schedule', hi: 'वर्कआउट शेड्यूल' },
    why: {
      en: 'So workouts fit your days, time and equipment.',
      hi: 'ताकि वर्कआउट आपके दिनों, समय और उपकरण के अनुसार हों।',
    },
  },
  {
    id: 'diet',
    required: true,
    title: { en: 'Food preferences', hi: 'खाने की पसंद' },
    why: {
      en: 'Meal plans respect your diet, allergies, budget and favourite cuisines.',
      hi: 'भोजन योजना आपके आहार, एलर्जी, बजट और पसंदीदा व्यंजनों का ध्यान रखती है।',
    },
  },
  {
    id: 'lifestyle',
    required: false,
    title: { en: 'Sleep and lifestyle', hi: 'नींद और जीवनशैली' },
    why: {
      en: 'Optional. Helps with recovery and hydration advice.',
      hi: 'वैकल्पिक। रिकवरी और पानी पीने की सलाह में मदद करता है।',
    },
  },
];

export type ProfileSections = {
  [K in StepId]?: z.output<(typeof STEP_SCHEMAS)[K]>;
};

/** Checks that need more than one step (e.g. target weight vs. current weight). */
export function crossStepIssues(sections: ProfileSections): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const current = sections.body?.currentWeightKg;
  const height = sections.body?.heightCm;
  const target = sections.goal?.targetWeightKg;
  const goal = sections.goal?.goal;
  if (current !== undefined && target !== undefined && goal) {
    if (LOSS_GOALS.includes(goal) && target >= current) {
      issues.push({
        path: 'goal.targetWeightKg',
        message: 'must be below your current weight for this goal',
      });
    }
    if (goal === 'weight_gain' && target <= current) {
      issues.push({
        path: 'goal.targetWeightKg',
        message: 'must be above your current weight for this goal',
      });
    }
  }
  // Safety rules (docs/plan/06 §1.2): no weight loss when underweight, no underweight target.
  if (height !== undefined && goal) {
    if (
      current !== undefined &&
      LOSS_GOALS.includes(goal) &&
      bmi(current, height) < BMI_CUTOFFS.underweight
    ) {
      issues.push({
        path: 'goal.goal',
        message:
          'is not available because your BMI is below 18.5; choose general fitness, strength or weight gain',
      });
    }
    if (target !== undefined && bmi(target, height) < BMI_CUTOFFS.underweight) {
      const minimum = Math.ceil(weightForBmi(BMI_CUTOFFS.underweight, height));
      issues.push({
        path: 'goal.targetWeightKg',
        message: `is below a healthy weight for your height; the minimum is ${minimum} kg`,
      });
    }
  }
  return issues;
}
