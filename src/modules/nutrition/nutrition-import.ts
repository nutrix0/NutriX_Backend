import type { Types } from 'mongoose';
import { checkNutritionContent, type NutritionCheck } from './content.js';
import type { FoodModel, RecipeModel } from './food.model.js';

export interface NutritionImportReport {
  foods: { created: number; updated: number; unchanged: number; retired: number };
  recipes: { created: number; updated: number; unchanged: number; retired: number };
}

const emptyCounts = () => ({ created: 0, updated: 0, unchanged: 0, retired: 0 });

/** Validates both content files; throws with every problem listed. */
export function assertNutritionContent(rawFoods: unknown, rawRecipes: unknown): NutritionCheck {
  const check = checkNutritionContent(rawFoods, rawRecipes);
  if (check.problems.length) {
    throw new Error(`Nutrition content is invalid:\n${check.problems.slice(0, 100).join('\n')}`);
  }
  return check;
}

/**
 * Upserts foods, then recipes, by slug and publishes them. Recipe nutrition, diet type, Jain
 * compatibility, allergens, flags and uncertainty are computed from the ingredients
 * (`computeRecipe`), never taken from the file. With `retireMissing`, items absent from the files
 * are soft-deleted (plans and logs keep their ids and snapshots).
 */
export async function importNutrition(
  models: { foods: FoodModel; recipes: RecipeModel },
  rawFoods: unknown,
  rawRecipes: unknown,
  opts: { reviewedBy?: string; retireMissing?: boolean } = {},
): Promise<NutritionImportReport> {
  const { foods, recipes } = assertNutritionContent(rawFoods, rawRecipes);
  const report: NutritionImportReport = { foods: emptyCounts(), recipes: emptyCounts() };
  const reviewed = opts.reviewedBy ? { reviewedBy: opts.reviewedBy } : {};
  const count = (
    bucket: NutritionImportReport['foods'],
    res: { upsertedCount: number; modifiedCount: number },
  ) => {
    if (res.upsertedCount) bucket.created += 1;
    else if (res.modifiedCount) bucket.updated += 1;
    else bucket.unchanged += 1;
  };

  for (const f of foods) {
    const res = await models.foods.updateOne(
      { slug: f.slug },
      {
        $set: {
          name: f.name,
          aliases: f.aliases,
          category: f.category,
          dietType: f.dietType,
          jainFriendly: f.jainFriendly,
          allergens: f.allergens,
          flags: f.flags,
          per100g: f.per100g,
          servings: f.servings,
          uncertaintyPct: f.uncertaintyPct,
          costTier: f.costTier,
          quality: {
            source: f.quality.source,
            grade: f.quality.grade,
            reference: f.quality.reference,
          },
          status: 'published',
          ...reviewed,
        },
        $unset: { deletedAt: 1 },
        $setOnInsert: { schemaVersion: 1, createdAt: new Date() },
      },
      // No automatic updatedAt, so an unchanged item reports as unchanged (set below if modified).
      { upsert: true, timestamps: false },
    );
    count(report.foods, res);
    if (res.modifiedCount || res.upsertedCount)
      await models.foods.updateOne({ slug: f.slug }, { $set: { updatedAt: new Date() } });
  }

  const foodDocs = await models.foods
    .find({ slug: { $in: foods.map((f) => f.slug) } }, { slug: 1 })
    .lean();
  const foodIdOf = new Map(foodDocs.map((d) => [d.slug, d._id]));

  for (const { recipe: r, computed } of recipes) {
    const ingredients = r.ingredients.map((ing) => ({
      foodId: foodIdOf.get(ing.food) as Types.ObjectId,
      grams: ing.grams,
      ...(ing.optional ? { optional: true } : {}),
    }));
    const res = await models.recipes.updateOne(
      { slug: r.slug },
      {
        $set: {
          name: r.name,
          aliases: r.aliases,
          cuisines: r.cuisines,
          mealSlots: r.mealSlots,
          tags: r.tags,
          role: r.role,
          ingredients,
          cookedYieldGrams: r.cookedYieldGrams,
          yieldServings: r.yieldServings,
          servings: r.servings,
          prepMinutes: r.prepMinutes,
          steps: r.steps,
          per100g: computed.per100g,
          dietType: computed.dietType,
          jainFriendly: computed.jainFriendly,
          allergens: computed.allergens,
          flags: computed.flags,
          uncertaintyPct: computed.uncertaintyPct,
          costTier: r.costTier ?? computed.costTier,
          status: 'published',
          ...reviewed,
        },
        $unset: { deletedAt: 1 },
        $setOnInsert: { schemaVersion: 1, createdAt: new Date() },
      },
      // No automatic updatedAt, so an unchanged item reports as unchanged (set below if modified).
      { upsert: true, timestamps: false },
    );
    count(report.recipes, res);
    if (res.modifiedCount || res.upsertedCount)
      await models.recipes.updateOne({ slug: r.slug }, { $set: { updatedAt: new Date() } });
  }

  if (opts.retireMissing) {
    const retire = { $set: { deletedAt: new Date(), status: 'draft' } };
    report.foods.retired = (
      await models.foods.updateMany(
        { slug: { $nin: foods.map((f) => f.slug) }, deletedAt: { $exists: false } },
        retire,
      )
    ).modifiedCount;
    report.recipes.retired = (
      await models.recipes.updateMany(
        { slug: { $nin: recipes.map((r) => r.recipe.slug) }, deletedAt: { $exists: false } },
        retire,
      )
    ).modifiedCount;
  }
  return report;
}
