import type { Types } from 'mongoose';
import type { ComputedRecipe } from '../../engine/nutrition/recipe.js';
import {
  cmsOwned,
  contentHash,
  importDecision,
  importMeta,
  NOT_CMS_OWNED,
  type CmsMeta,
} from '../cms/cms-meta.js';
import {
  ContentRevision,
  publishedData,
  type ContentRevisionModel,
} from '../cms/revision.model.js';
import {
  checkNutritionContent,
  FoodContentSchema,
  RecipeContentSchema,
  type FoodContent,
  type NutritionCheck,
  type RecipeContent,
} from './content.js';
import type { FoodModel, RecipeModel } from './food.model.js';

interface Counts {
  created: number;
  updated: number;
  unchanged: number;
  retired: number;
  /** Slugs skipped because the live item was changed in the CMS (export it first). */
  conflicts: string[];
}
export interface NutritionImportReport {
  foods: Counts;
  recipes: Counts;
}

const emptyCounts = (): Counts => ({
  created: 0,
  updated: 0,
  unchanged: 0,
  retired: 0,
  conflicts: [],
});

/** Live-document fields for one content food. */
export function foodFields(f: FoodContent) {
  return {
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
      ...(f.quality.note ? { note: f.quality.note } : {}),
    },
  };
}

/** Live-document fields for one content recipe: nutrition and safety flags are computed. */
export function recipeFields(
  r: RecipeContent,
  computed: ComputedRecipe,
  ingredients: { foodId: Types.ObjectId; grams: number; optional?: boolean }[],
) {
  return {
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
  };
}

/** True when a raw file item may be written (not owned by the CMS with different content). */
function writable(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } },
  owned: ReadonlyMap<string, CmsMeta>,
  raw: unknown,
): boolean {
  const slug = (raw as { slug?: unknown } | null)?.slug;
  const meta = typeof slug === 'string' ? owned.get(slug) : undefined;
  if (!meta) return true;
  const parsed = schema.safeParse(raw);
  return parsed.success && importDecision(meta, contentHash(parsed.data)) === 'write';
}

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
  opts: { reviewedBy?: string; retireMissing?: boolean; revisions?: ContentRevisionModel } = {},
): Promise<NutritionImportReport> {
  // Items changed in the CMS win until they are exported back to the files: they are skipped,
  // and recipes are computed with the CMS version of a food (see ADR 0013).
  const ownedFoods = await cmsOwned(models.foods, 'slug');
  const ownedRecipes = await cmsOwned(models.recipes, 'slug');
  const skipFoods = new Set<string>();
  const skipRecipes = new Set<string>();
  let foodsInput = rawFoods;
  if (ownedFoods.size && Array.isArray(rawFoods)) {
    const cmsData = await publishedData(opts.revisions ?? ContentRevision, 'foods', ownedFoods);
    foodsInput = rawFoods.map((raw: unknown) => {
      if (writable(FoodContentSchema, ownedFoods, raw)) return raw;
      const slug = String((raw as { slug: unknown }).slug);
      skipFoods.add(slug);
      return cmsData.get(slug) ?? raw;
    });
  }
  if (ownedRecipes.size && Array.isArray(rawRecipes)) {
    for (const raw of rawRecipes as unknown[])
      if (!writable(RecipeContentSchema, ownedRecipes, raw))
        skipRecipes.add(String((raw as { slug: unknown }).slug));
  }

  const { foods, recipes } = assertNutritionContent(foodsInput, rawRecipes);
  const report: NutritionImportReport = { foods: emptyCounts(), recipes: emptyCounts() };
  const reviewed = opts.reviewedBy ? { reviewedBy: opts.reviewedBy } : {};
  const count = (bucket: Counts, res: { upsertedCount: number; modifiedCount: number }) => {
    if (res.upsertedCount) bucket.created += 1;
    else if (res.modifiedCount) bucket.updated += 1;
    else bucket.unchanged += 1;
  };

  for (const f of foods) {
    if (skipFoods.has(f.slug)) {
      report.foods.conflicts.push(f.slug);
      continue;
    }
    const res = await models.foods.updateOne(
      { slug: f.slug },
      {
        $set: {
          ...foodFields(f),
          status: 'published',
          cms: importMeta(contentHash(f)),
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
    if (skipRecipes.has(r.slug)) {
      report.recipes.conflicts.push(r.slug);
      continue;
    }
    const ingredients = r.ingredients.map((ing) => ({
      foodId: foodIdOf.get(ing.food) as Types.ObjectId,
      grams: ing.grams,
      ...(ing.optional ? { optional: true } : {}),
    }));
    const res = await models.recipes.updateOne(
      { slug: r.slug },
      {
        $set: {
          ...recipeFields(r, computed, ingredients),
          status: 'published',
          cms: importMeta(contentHash(r)),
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
        {
          slug: { $nin: foods.map((f) => f.slug) },
          deletedAt: { $exists: false },
          ...NOT_CMS_OWNED,
        },
        retire,
      )
    ).modifiedCount;
    report.recipes.retired = (
      await models.recipes.updateMany(
        {
          slug: { $nin: recipes.map((r) => r.recipe.slug) },
          deletedAt: { $exists: false },
          ...NOT_CMS_OWNED,
        },
        retire,
      )
    ).modifiedCount;
  }
  return report;
}
