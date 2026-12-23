import { readFileSync } from 'node:fs';
import type { ExerciseInfo, LibraryItem, RecipeInfo } from '../../src/engine/index.js';
import { checkNutritionContent, toFoodInfo } from '../../src/modules/nutrition/content.js';
import { checkExerciseFile } from '../../src/modules/workouts/exercise-import.js';

/** The shipped food and recipe library (ids = slugs), as the API's library cache orders it. */
export function realFoodLibrary(): LibraryItem[] {
  const check = checkNutritionContent(
    JSON.parse(readFileSync('content/foods.json', 'utf8')),
    JSON.parse(readFileSync('content/recipes.json', 'utf8')),
  );
  if (check.problems.length) throw new Error('content problems');
  const recipes = check.recipes.map(({ recipe: r, computed: c }): RecipeInfo => ({
    kind: 'recipe',
    id: r.slug,
    slug: r.slug,
    name: r.name,
    aliases: r.aliases,
    dietType: c.dietType,
    jainFriendly: c.jainFriendly,
    allergens: c.allergens,
    flags: c.flags,
    per100g: c.per100g,
    servings: r.servings,
    uncertaintyPct: c.uncertaintyPct,
    costTier: r.costTier ?? c.costTier,
    cuisines: r.cuisines,
    mealSlots: r.mealSlots,
    tags: r.tags,
    ingredients: r.ingredients.map((i) => ({
      foodId: i.food,
      grams: i.grams,
      ...(i.optional ? { optional: true } : {}),
    })),
    cookedYieldGrams: r.cookedYieldGrams,
    yieldServings: r.yieldServings,
    prepMinutes: r.prepMinutes,
    role: r.role,
  }));
  return [...check.foods.map(toFoodInfo), ...recipes].sort((a, b) =>
    a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0,
  );
}

/** The shipped exercise library (ids = slugs). */
export function realExerciseLibrary(): ExerciseInfo[] {
  const { problems, exercises } = checkExerciseFile(
    JSON.parse(readFileSync('content/exercises.json', 'utf8')),
  );
  if (problems.length) throw new Error('exercise content problems');
  const slugs = new Set(exercises.map((e) => e.slug));
  return exercises.map((e) => ({
    id: e.slug,
    slug: e.slug,
    primaryMuscles: e.primaryMuscles,
    secondaryMuscles: e.secondaryMuscles,
    movementPattern: e.movementPattern,
    equipment: e.equipment,
    location: e.location,
    difficulty: e.difficulty,
    impact: e.impact,
    mechanics: e.mechanics,
    unilateral: e.unilateral,
    trackingType: e.trackingType,
    contraindicationTags: e.contraindicationTags,
    alternativeIds: e.alternatives.filter((s) => slugs.has(s)),
    progressionIds: e.progressions,
    regressionIds: e.regressions,
  }));
}
