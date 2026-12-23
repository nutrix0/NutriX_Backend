/**
 * Plain data the nutrition engine works on. The database layer maps documents to these;
 * the engine never does I/O.
 */
import type { ConstraintTag } from '../vocab.js';
import type { Text } from '../workout/plan.js';
import type { Nutrients } from './nutrients.js';
import type {
  Allergen,
  Budget,
  Cuisine,
  DietRestriction,
  DietType,
  FoodCategory,
  FoodFlag,
  MealSlot,
  NutrientSource,
  QualityGrade,
  RecipeTag,
} from './vocab.js';

export type { Text };

export interface Serving {
  /** Stable key, e.g. "katori", "piece", "100g". */
  key: string;
  label: Text;
  grams: number;
  default?: boolean;
}

/** What every library item (food or recipe) shares, so search, logging and plans treat both alike. */
export interface ItemBase {
  id: string;
  slug: string;
  name: Text;
  aliases: readonly string[];
  /** Strictest diet that may eat it (see DIET_RANK). */
  dietType: DietType;
  jainFriendly: boolean;
  allergens: readonly Allergen[];
  flags: readonly FoodFlag[];
  per100g: Nutrients;
  servings: readonly Serving[];
  /** ± percentage on energy (and proportionally on macros). */
  uncertaintyPct: number;
  costTier: 1 | 2 | 3;
}

export interface FoodInfo extends ItemBase {
  kind: 'food';
  category: FoodCategory;
  quality: { source: NutrientSource; grade: QualityGrade; reference?: string };
}

export interface RecipeIngredient {
  foodId: string;
  /** Raw (as purchased, edible portion) grams for the whole recipe. */
  grams: number;
  optional?: boolean;
}

export interface RecipeInfo extends ItemBase {
  kind: 'recipe';
  cuisines: readonly Cuisine[];
  mealSlots: readonly MealSlot[];
  tags: readonly RecipeTag[];
  ingredients: readonly RecipeIngredient[];
  /** Total cooked weight of the whole recipe (after water absorption / evaporation). */
  cookedYieldGrams: number;
  /** How many standard servings the recipe makes. */
  yieldServings: number;
  prepMinutes: number;
  /** A main dish (dal, sabzi, curry, rice/roti) vs. a side or accompaniment (raita, salad, chutney). */
  role: 'main' | 'staple' | 'side' | 'snack' | 'drink' | 'complete';
}

export type LibraryItem = FoodInfo | RecipeInfo;

/** The user's dietary profile, from onboarding + health screening. */
export interface DietProfile {
  dietType: DietType;
  jain: boolean;
  allergies: readonly Allergen[];
  restrictions: readonly DietRestriction[];
  cuisines: readonly Cuisine[];
  budget: Budget;
  mealsPerDay: 3 | 4 | 5 | 6;
  dislikedItemIds: readonly string[];
  /** Safety constraint tags from health screening (no_fasting, pregnancy_safe_only, …). */
  constraintTags: readonly ConstraintTag[];
}

/** Daily targets the planner aims for (from the targets engine). */
export interface NutritionTargets {
  kcal: number;
  kcalRange: { min: number; max: number };
  proteinG: number;
  carbsG: number;
  fatG: number;
  fibreG: number;
  waterMl: number;
}
