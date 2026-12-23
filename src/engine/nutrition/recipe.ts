/**
 * Recipe nutrition is always computed from ingredients, never hand-entered (docs/plan/03 §6).
 */
import {
  combinedUncertaintyPct,
  forGrams,
  roundNutrients,
  scaleNutrients,
  sumNutrients,
  type Nutrients,
} from './nutrients.js';
import type { FoodInfo, RecipeIngredient } from './types.js';
import {
  ALLERGENS,
  DIET_RANK,
  DIET_TYPES,
  FOOD_FLAGS,
  type Allergen,
  type DietType,
  type FoodFlag,
} from './vocab.js';

/** Extra uncertainty from cooking (oil absorption, water loss, portion variation), in percent. */
export const COOKING_UNCERTAINTY_PCT = 10;

export interface ComputedRecipe {
  per100g: Nutrients;
  /** Nutrients of the whole pot, before dividing into servings. */
  total: Nutrients;
  rawGrams: number;
  dietType: DietType;
  jainFriendly: boolean;
  allergens: Allergen[];
  flags: FoodFlag[];
  uncertaintyPct: number;
  /** Ingredient-weighted cost tier, rounded up. */
  costTier: 1 | 2 | 3;
}

export class RecipeComputationError extends Error {}

/**
 * Totals the ingredients, spreads them over the cooked weight, and derives the diet type (the most
 * permissive ingredient wins), Jain compatibility (all ingredients), allergens and flags (union).
 * Optional ingredients are counted: what's shown is what the recipe says to cook.
 */
export function computeRecipe(
  ingredients: readonly RecipeIngredient[],
  cookedYieldGrams: number,
  foods: ReadonlyMap<string, FoodInfo>,
): ComputedRecipe {
  if (ingredients.length === 0)
    throw new RecipeComputationError('A recipe needs at least one ingredient');
  if (!(cookedYieldGrams > 0))
    throw new RecipeComputationError('cookedYieldGrams must be positive');

  const parts: { food: FoodInfo; grams: number; nutrients: Nutrients }[] = [];
  for (const ing of ingredients) {
    const food = foods.get(ing.foodId);
    if (!food) throw new RecipeComputationError(`Unknown ingredient ${ing.foodId}`);
    if (!(ing.grams > 0))
      throw new RecipeComputationError(`Ingredient ${food.slug} needs positive grams`);
    parts.push({ food, grams: ing.grams, nutrients: forGrams(food.per100g, ing.grams) });
  }

  const total = sumNutrients(parts.map((p) => p.nutrients));
  const rawGrams = parts.reduce((s, p) => s + p.grams, 0);
  const rank = Math.max(...parts.map((p) => DIET_RANK[p.food.dietType]));
  const dietType = DIET_TYPES.find((d) => DIET_RANK[d] === rank) ?? 'non_vegetarian';
  const allergenSet = new Set(parts.flatMap((p) => p.food.allergens));
  const flagSet = new Set(parts.flatMap((p) => p.food.flags));

  const ingredientUncertainty = combinedUncertaintyPct(
    parts.map((p) => ({ kcal: p.nutrients.kcal, uncertaintyPct: p.food.uncertaintyPct })),
  );
  const uncertaintyPct = Math.round(
    Math.sqrt(ingredientUncertainty ** 2 + COOKING_UNCERTAINTY_PCT ** 2),
  );

  const weightedCost =
    parts.reduce((s, p) => s + p.food.costTier * p.nutrients.kcal, 0) / Math.max(1, total.kcal);
  const costTier = Math.min(3, Math.max(1, Math.ceil(weightedCost - 0.15))) as 1 | 2 | 3;

  return {
    per100g: roundNutrients(scaleNutrients(total, 100 / cookedYieldGrams)),
    total: roundNutrients(total),
    rawGrams,
    dietType,
    jainFriendly: parts.every((p) => p.food.jainFriendly),
    allergens: ALLERGENS.filter((a) => allergenSet.has(a)),
    flags: FOOD_FLAGS.filter((f) => flagSet.has(f)),
    uncertaintyPct,
    costTier,
  };
}
