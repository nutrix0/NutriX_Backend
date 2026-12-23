/**
 * Food and recipe content files (content/food-sources.json → content/foods.json, content/recipes.json):
 * Zod schemas and pure consistency checks. Used by scripts/build-foods.ts, scripts/check-nutrition.ts,
 * the importer and the tests. No database code here.
 */
import { z } from 'zod';
import { atwaterKcal, NUTRIENT_KEYS, type Nutrients } from '../../engine/nutrition/nutrients.js';
import {
  computeRecipe,
  RecipeComputationError,
  type ComputedRecipe,
} from '../../engine/nutrition/recipe.js';
import type { FoodInfo } from '../../engine/nutrition/types.js';
import {
  ALLERGENS,
  CUISINES,
  DIET_RANK,
  DIET_TYPES,
  FOOD_CATEGORIES,
  FOOD_FLAGS,
  MEAL_SLOTS,
  NUTRIENT_SOURCES,
  QUALITY_GRADES,
  RECIPE_TAGS,
} from '../../engine/nutrition/vocab.js';

const Text = z.object({ en: z.string().min(1).max(400), hi: z.string().min(1).max(400) }).strict();
const Slug = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  .max(80);
const Alias = z
  .string()
  .min(1)
  .max(60)
  .refine((s) => s === s.toLowerCase().trim(), { error: 'aliases are lower-case and trimmed' });

const NutrientsSchema = z
  .object(
    Object.fromEntries(
      NUTRIENT_KEYS.map((k) => [
        k,
        z
          .number()
          .min(0)
          .max(k === 'sodiumMg' ? 40_000 : 1000),
      ]),
    ),
  )
  .strict() as unknown as z.ZodType<Nutrients>;

export const ServingSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-z0-9_]+$/)
      .max(40),
    label: Text,
    grams: z.number().positive().max(2000),
    default: z.boolean().optional(),
  })
  .strict();

const servingsList = z
  .array(ServingSchema)
  .min(1)
  .max(8)
  .refine((s) => s.filter((x) => x.default).length === 1, {
    error: 'exactly one serving must be the default',
  })
  .refine((s) => new Set(s.map((x) => x.key)).size === s.length, {
    error: 'serving keys must be unique',
  });

const FoodIdentity = {
  slug: Slug,
  name: Text,
  aliases: z.array(Alias).max(20).default([]),
  category: z.enum(FOOD_CATEGORIES),
  dietType: z.enum(DIET_TYPES),
  jainFriendly: z.boolean(),
  allergens: z.array(z.enum(ALLERGENS)).default([]),
  flags: z.array(z.enum(FOOD_FLAGS)).default([]),
  costTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  servings: servingsList,
};

/** A curated food: identity + where its nutrient values come from. */
export const FoodSourceSchema = z
  .object({
    ...FoodIdentity,
    usda: z
      .object({
        fdcId: z.number().int().positive(),
        /** Substring that must appear in the USDA description (guards against a wrong id). */
        expect: z.string().min(3),
        /** Set when the USDA item is a stand-in for the Indian food (explains the choice). */
        proxy: z.string().min(10).optional(),
      })
      .strict()
      .optional(),
    estimated: z
      .object({ per100g: NutrientsSchema, basis: z.string().min(10), reference: z.string().min(3) })
      .strict()
      .optional(),
  })
  .strict()
  .refine((f) => (f.usda ? 1 : 0) + (f.estimated ? 1 : 0) === 1, {
    error: 'exactly one of usda or estimated is required',
  });
export type FoodSource = z.infer<typeof FoodSourceSchema>;

/** A built food (content/foods.json): identity + per-100 g nutrients + provenance. */
export const FoodContentSchema = z
  .object({
    ...FoodIdentity,
    per100g: NutrientsSchema,
    quality: z
      .object({
        source: z.enum(NUTRIENT_SOURCES),
        grade: z.enum(QUALITY_GRADES),
        reference: z.string().min(3).max(300),
        note: z.string().max(300).optional(),
      })
      .strict(),
    uncertaintyPct: z.number().int().min(1).max(60),
  })
  .strict();
export type FoodContent = z.infer<typeof FoodContentSchema>;

export const RecipeContentSchema = z
  .object({
    slug: Slug,
    name: Text,
    aliases: z.array(Alias).max(20).default([]),
    cuisines: z.array(z.enum(CUISINES)).min(1).max(8),
    mealSlots: z.array(z.enum(MEAL_SLOTS)).min(1),
    tags: z.array(z.enum(RECIPE_TAGS)).default([]),
    role: z.enum(['main', 'staple', 'side', 'snack', 'drink', 'complete']),
    ingredients: z
      .array(
        z
          .object({
            food: Slug,
            grams: z.number().positive().max(5000),
            optional: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(25),
    cookedYieldGrams: z.number().positive().max(20_000),
    yieldServings: z.number().positive().max(40),
    servings: servingsList,
    prepMinutes: z.number().int().min(1).max(600),
    steps: z.array(Text).min(3).max(8),
    costTier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  })
  .strict();
export type RecipeContent = z.infer<typeof RecipeContentSchema>;

/** Uncertainty (± % of energy) by quality grade. */
export const GRADE_UNCERTAINTY_PCT = { A: 8, B: 12, C: 25 } as const;

/** Engine view of a content food, keyed by slug (content files reference foods by slug). */
export function toFoodInfo(f: FoodContent): FoodInfo {
  return {
    kind: 'food',
    id: f.slug,
    slug: f.slug,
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
    quality: { source: f.quality.source, grade: f.quality.grade, reference: f.quality.reference },
  };
}

const NON_VEG_CATEGORIES = new Set(['meat', 'poultry', 'fish', 'seafood']);

/** Diet, allergen and flag consistency of one food. Returns problem messages. */
export function foodConsistencyProblems(f: FoodContent | FoodSource): string[] {
  const p: string[] = [];
  const rank = DIET_RANK[f.dietType];
  const has = (flag: (typeof FOOD_FLAGS)[number]) => f.flags.includes(flag);
  if (NON_VEG_CATEGORIES.has(f.category) && f.dietType !== 'non_vegetarian')
    p.push('meat/fish must be non_vegetarian');
  if (
    (has('beef') || has('pork') || has('non_halal_meat') || has('high_mercury_fish')) &&
    f.dietType !== 'non_vegetarian'
  )
    p.push('beef/pork/fish flags require non_vegetarian');
  if (has('beef') && !NON_VEG_CATEGORIES.has(f.category)) p.push('beef flag on a non-meat food');
  if (f.allergens.includes('egg') && rank < DIET_RANK.eggetarian)
    p.push('egg allergen requires eggetarian or above');
  if (f.category === 'egg' && !f.allergens.includes('egg'))
    p.push('eggs must carry the egg allergen');
  if (f.category === 'egg' && f.dietType !== 'eggetarian') p.push('eggs are eggetarian');
  if (f.category === 'dairy' && !f.allergens.includes('milk'))
    p.push('dairy must carry the milk allergen');
  if (
    (f.allergens.includes('milk') || has('lactose') || has('honey')) &&
    rank < DIET_RANK.vegetarian
  )
    p.push('milk/honey are not vegan');
  if (f.category === 'fish' && !f.allergens.includes('fish'))
    p.push('fish must carry the fish allergen');
  if (f.category === 'seafood' && !f.allergens.includes('shellfish'))
    p.push('seafood must carry the shellfish allergen');
  if (
    f.jainFriendly &&
    (rank > DIET_RANK.vegetarian ||
      has('root_vegetable') ||
      has('onion_garlic') ||
      has('mushroom') ||
      has('honey') ||
      has('alcohol') ||
      has('gelatin'))
  )
    p.push('not Jain-friendly: roots, onion/garlic, mushroom, honey, egg or meat');
  if (!/\p{Script=Devanagari}/u.test(f.name.hi)) p.push('Hindi name must be in Devanagari');
  return p;
}

/**
 * Foods whose stated energy legitimately differs from general Atwater factors: USDA uses food-specific
 * energy conversion factors for spices, leavening agents and cocoa (fibre-rich, low-digestibility
 * matrices). They are used in gram amounts, so the effect on a meal is negligible.
 */
export const ATWATER_EXEMPT_CATEGORIES: ReadonlySet<string> = new Set(['spice_condiment']);
export const ATWATER_EXEMPT_SLUGS: ReadonlySet<string> = new Set(['cocoa-powder']);

/** |Atwater − stated kcal| must be within max(15 %, 25 kcal) (macro sanity checks always apply). */
export function atwaterProblem(slug: string, n: Nutrients, exempt = false): string | null {
  const calc = atwaterKcal(n);
  const diff = Math.abs(calc - n.kcal);
  if (!exempt && diff > Math.max(0.15 * n.kcal, 25)) {
    return `${slug}: energy ${n.kcal} kcal is inconsistent with macros (Atwater ≈ ${Math.round(calc)} kcal)`;
  }
  // USDA measures sugars analytically but carbohydrate "by difference", so dairy can show sugar a few
  // tenths of a gram above total carbohydrate; allow that measurement tolerance.
  if (n.fibreG > n.carbsG + 0.6) return `${slug}: fibre exceeds total carbohydrate`;
  if (n.sugarG > n.carbsG + 0.6) return `${slug}: sugar exceeds total carbohydrate`;
  if (n.proteinG + n.fatG + n.carbsG > 101) return `${slug}: macros exceed 100 g per 100 g`;
  return null;
}

export interface CheckedRecipe {
  recipe: RecipeContent;
  computed: ComputedRecipe;
  /** Nutrients of the default serving. */
  perServing: Nutrients;
  defaultServingGrams: number;
}

export interface NutritionCheck {
  problems: string[];
  foods: FoodContent[];
  recipes: CheckedRecipe[];
}

function zodProblems(prefix: string, error: z.ZodError): string[] {
  return error.issues.map(
    (i) => `${prefix}${i.path.length ? `.${i.path.join('.')}` : ''}: ${i.message}`,
  );
}

/** Validates content/foods.json and content/recipes.json together. */
export function checkNutritionContent(rawFoods: unknown, rawRecipes: unknown): NutritionCheck {
  const problems: string[] = [];
  const foods: FoodContent[] = [];
  const recipes: CheckedRecipe[] = [];

  if (!Array.isArray(rawFoods))
    return { problems: ['foods.json must be an array'], foods, recipes };
  if (!Array.isArray(rawRecipes))
    return { problems: ['recipes.json must be an array'], foods, recipes };

  const foodSlugs = new Set<string>();
  rawFoods.forEach((raw, i) => {
    const parsed = FoodContentSchema.safeParse(raw);
    if (!parsed.success) {
      problems.push(...zodProblems(`foods[${i}]`, parsed.error));
      return;
    }
    const f = parsed.data;
    if (foodSlugs.has(f.slug)) problems.push(`foods: duplicate slug ${f.slug}`);
    foodSlugs.add(f.slug);
    for (const m of foodConsistencyProblems(f)) problems.push(`${f.slug}: ${m}`);
    const atwater = atwaterProblem(
      f.slug,
      f.per100g,
      ATWATER_EXEMPT_CATEGORIES.has(f.category) || ATWATER_EXEMPT_SLUGS.has(f.slug),
    );
    if (atwater) problems.push(atwater);
    if (f.uncertaintyPct !== GRADE_UNCERTAINTY_PCT[f.quality.grade])
      problems.push(
        `${f.slug}: uncertaintyPct must be ${GRADE_UNCERTAINTY_PCT[f.quality.grade]} for grade ${f.quality.grade}`,
      );
    foods.push(f);
  });

  const infoMap = new Map(foods.map((f) => [f.slug, toFoodInfo(f)]));
  const recipeSlugs = new Set<string>();
  rawRecipes.forEach((raw, i) => {
    const parsed = RecipeContentSchema.safeParse(raw);
    if (!parsed.success) {
      problems.push(...zodProblems(`recipes[${i}]`, parsed.error));
      return;
    }
    const r = parsed.data;
    const where = `recipe ${r.slug}`;
    if (recipeSlugs.has(r.slug)) problems.push(`recipes: duplicate slug ${r.slug}`);
    if (foodSlugs.has(r.slug)) problems.push(`${where}: slug clashes with a food`);
    recipeSlugs.add(r.slug);
    if (!/\p{Script=Devanagari}/u.test(r.name.hi))
      problems.push(`${where}: Hindi name must be in Devanagari`);
    if (r.steps.some((s) => !/\p{Script=Devanagari}/u.test(s.hi)))
      problems.push(`${where}: every step needs Hindi`);

    const missing = r.ingredients.filter((ing) => !infoMap.has(ing.food)).map((ing) => ing.food);
    if (missing.length) {
      problems.push(`${where}: unknown ingredients ${missing.join(', ')}`);
      return;
    }
    if (new Set(r.ingredients.map((x) => x.food)).size !== r.ingredients.length)
      problems.push(`${where}: an ingredient is listed twice`);

    let computed: ComputedRecipe;
    try {
      computed = computeRecipe(
        r.ingredients.map((x) => ({
          foodId: x.food,
          grams: x.grams,
          ...(x.optional ? { optional: true } : {}),
        })),
        r.cookedYieldGrams,
        infoMap,
      );
    } catch (err) {
      problems.push(
        `${where}: ${err instanceof RecipeComputationError ? err.message : String(err)}`,
      );
      return;
    }

    const def = r.servings.find((s) => s.default);
    if (!def) return; // schema already reported
    const totalServingGrams = def.grams * r.yieldServings;
    if (Math.abs(totalServingGrams - r.cookedYieldGrams) > 0.15 * r.cookedYieldGrams)
      problems.push(
        `${where}: default serving ${def.grams} g × ${r.yieldServings} = ${totalServingGrams} g, but the pot yields ${r.cookedYieldGrams} g`,
      );
    const perServing = Object.fromEntries(
      NUTRIENT_KEYS.map((k) => [k, (computed.per100g[k] * def.grams) / 100]),
    ) as Nutrients;
    // Chutneys, condiments and unsweetened drinks can legitimately be near zero.
    const minKcal = r.role === 'side' || r.role === 'drink' ? 2 : 20;
    if (perServing.kcal < minKcal || perServing.kcal > 1100)
      problems.push(
        `${where}: default serving is ${Math.round(perServing.kcal)} kcal (expected ${minKcal}–1100)`,
      );
    if (
      r.tags.includes('high_protein') &&
      perServing.proteinG < 10 &&
      perServing.proteinG * 4 < 0.2 * perServing.kcal
    )
      problems.push(
        `${where}: tagged high_protein but a serving has ${perServing.proteinG.toFixed(1)} g protein`,
      );
    // Cooking drives off water, but a home dish rarely loses more than ~60 % of its raw weight.
    if (r.cookedYieldGrams < computed.rawGrams * 0.4)
      problems.push(
        `${where}: cooked yield ${r.cookedYieldGrams} g is implausibly low for ${computed.rawGrams} g raw`,
      );
    recipes.push({ recipe: r, computed, perServing, defaultServingGrams: def.grams });
  });

  return { problems, foods, recipes };
}
