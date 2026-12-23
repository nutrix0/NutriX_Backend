/**
 * Nutrition vocabulary shared by the food library, the meal planner, validators and the API.
 * Diet, allergen, restriction, cuisine and budget values are the onboarding values (one source).
 */

export const DIET_TYPES = ['vegetarian', 'eggetarian', 'non_vegetarian', 'vegan'] as const;
export type DietType = (typeof DIET_TYPES)[number];

/**
 * Diets from strictest to most permissive. A food is tagged with the strictest diet that may eat it
 * (paneer → vegetarian, egg → eggetarian); a user may eat a food whose rank ≤ their own.
 */
export const DIET_RANK: Record<DietType, number> = {
  vegan: 0,
  vegetarian: 1,
  eggetarian: 2,
  non_vegetarian: 3,
};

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
export type Allergen = (typeof ALLERGENS)[number];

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
export type DietRestriction = (typeof DIET_RESTRICTIONS)[number];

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
export type Cuisine = (typeof CUISINES)[number];

export const BUDGETS = ['low', 'medium', 'high'] as const;
export type Budget = (typeof BUDGETS)[number];
/** Highest cost tier (1 cheap – 3 premium) allowed per budget. */
export const BUDGET_MAX_COST_TIER: Record<Budget, 1 | 2 | 3> = { low: 1, medium: 2, high: 3 };

export const FOOD_CATEGORIES = [
  'cereal',
  'millet',
  'pulse',
  'vegetable',
  'leafy_vegetable',
  'root_tuber',
  'fruit',
  'dairy',
  'egg',
  'meat',
  'poultry',
  'fish',
  'seafood',
  'nut_seed',
  'oil_fat',
  'sugar_sweet',
  'spice_condiment',
  'beverage',
  'packaged',
] as const;
export type FoodCategory = (typeof FOOD_CATEGORIES)[number];

/**
 * Ingredient flags used by restrictions and safety rules. Foods carry them; recipes inherit the
 * union from their ingredients.
 */
export const FOOD_FLAGS = [
  'onion_garlic', // onion, garlic, leek, spring onion, shallot, chives
  'root_vegetable', // potato, carrot, beet, radish… (Jain diets exclude)
  'mushroom',
  'beef',
  'pork',
  'non_halal_meat', // pork and anything not halal-compatible by nature
  'lactose', // contains meaningful lactose (milk, cream, paneer…); ghee and hard cheese don't
  'honey', // not vegan
  'gelatin',
  'alcohol',
  'caffeine',
  'high_mercury_fish', // pregnancy caution
  'raw_or_undercooked', // raw egg, sushi… (pregnancy caution)
  'unpasteurised', // pregnancy caution
  'added_sugar',
] as const;
export type FoodFlag = (typeof FOOD_FLAGS)[number];

export const MEAL_SLOTS = [
  'breakfast',
  'mid_morning',
  'lunch',
  'evening_snack',
  'dinner',
  'bedtime',
] as const;
export type MealSlot = (typeof MEAL_SLOTS)[number];

/** Which slots a plan uses for a given meals-per-day choice (onboarding allows 3–6). */
export const SLOTS_FOR_MEALS: Record<3 | 4 | 5 | 6, readonly MealSlot[]> = {
  3: ['breakfast', 'lunch', 'dinner'],
  4: ['breakfast', 'lunch', 'evening_snack', 'dinner'],
  5: ['breakfast', 'mid_morning', 'lunch', 'evening_snack', 'dinner'],
  6: ['breakfast', 'mid_morning', 'lunch', 'evening_snack', 'dinner', 'bedtime'],
};

/** Share of the day's calories per slot (normalised over the slots in use). */
export const SLOT_CALORIE_WEIGHT: Record<MealSlot, number> = {
  breakfast: 25,
  mid_morning: 10,
  lunch: 30,
  evening_snack: 12,
  dinner: 28,
  bedtime: 6,
};

/** Data source and quality of a food's nutrient values (docs/plan/03 §6). */
export const NUTRIENT_SOURCES = ['USDA_SR', 'IFCT2017', 'label', 'computed', 'estimated'] as const;
export type NutrientSource = (typeof NUTRIENT_SOURCES)[number];
export const QUALITY_GRADES = ['A', 'B', 'C'] as const;
export type QualityGrade = (typeof QUALITY_GRADES)[number];

export const FOOD_LOG_SOURCES = ['plan', 'search', 'quick_add', 'recent'] as const;
export type FoodLogSource = (typeof FOOD_LOG_SOURCES)[number];

export const RECIPE_TAGS = [
  'high_protein',
  'high_fibre',
  'no_cook',
  'quick',
  'tiffin_friendly',
  'one_pot',
  'fermented',
  'festive',
  'kid_friendly',
  'low_oil',
  'pre_workout',
  'post_workout',
] as const;
export type RecipeTag = (typeof RECIPE_TAGS)[number];
