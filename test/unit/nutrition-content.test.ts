import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CUISINES, DIET_TYPES, MEAL_SLOTS } from '../../src/engine/nutrition/vocab.js';
import {
  atwaterProblem,
  checkNutritionContent,
  foodConsistencyProblems,
  FoodContentSchema,
  FoodSourceSchema,
  GRADE_UNCERTAINTY_PCT,
  RecipeContentSchema,
  type FoodContent,
  type RecipeContent,
} from '../../src/modules/nutrition/content.js';

const read = (p: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8'));
const realFoods = read('content/foods.json') as FoodContent[];
const realRecipes = read('content/recipes.json') as RecipeContent[];
const realSources = read('content/food-sources.json') as unknown[];

const serving = { key: '100g', label: { en: '100 g', hi: '100 ग्राम' }, grams: 100, default: true };

function food(over: Partial<FoodContent> = {}): FoodContent {
  return {
    slug: 'test-food',
    name: { en: 'Test food', hi: 'परीक्षण' },
    aliases: [],
    category: 'cereal',
    dietType: 'vegan',
    jainFriendly: true,
    allergens: [],
    flags: [],
    costTier: 1,
    servings: [serving],
    // 4×10 + 4×(60−5) + 2×5 + 9×5 = 315
    per100g: { kcal: 315, proteinG: 10, carbsG: 60, fatG: 5, fibreG: 5, sugarG: 1, sodiumMg: 10 },
    quality: { source: 'USDA_SR', grade: 'A', reference: 'USDA FDC 1: test' },
    uncertaintyPct: 8,
    ...over,
  };
}

function recipe(over: Partial<RecipeContent> = {}): RecipeContent {
  return {
    slug: 'test-recipe',
    name: { en: 'Test recipe', hi: 'परीक्षण व्यंजन' },
    aliases: [],
    cuisines: ['north_indian'],
    mealSlots: ['lunch'],
    tags: [],
    role: 'main',
    ingredients: [
      { food: 'grain', grams: 100 },
      { food: 'oil', grams: 10 },
    ],
    cookedYieldGrams: 300,
    yieldServings: 2,
    servings: [
      { key: 'katori', label: { en: '1 katori', hi: '1 कटोरी' }, grams: 150, default: true },
    ],
    prepMinutes: 20,
    steps: [
      { en: 'One', hi: 'एक' },
      { en: 'Two', hi: 'दो' },
      { en: 'Three', hi: 'तीन' },
    ],
    ...over,
  };
}

const grain = food({ slug: 'grain' });
const oil = food({
  slug: 'oil',
  category: 'oil_fat',
  per100g: { kcal: 884, proteinG: 0, carbsG: 0, fatG: 100, fibreG: 0, sugarG: 0, sodiumMg: 0 },
});

describe('real content files', () => {
  const result = checkNutritionContent(realFoods, realRecipes);

  it('pass every check', () => {
    expect(result.problems).toEqual([]);
    expect(result.foods).toHaveLength(realFoods.length);
    expect(result.recipes).toHaveLength(realRecipes.length);
  });

  it('every food source validates and matches the built file', () => {
    for (const s of realSources) expect(FoodSourceSchema.safeParse(s).success).toBe(true);
    expect(realFoods.map((f) => f.slug)).toEqual(
      (realSources as { slug: string }[]).map((s) => s.slug),
    );
  });

  it('meets the size and coverage targets', () => {
    expect(realFoods.length).toBeGreaterThanOrEqual(240);
    expect(realRecipes.length).toBeGreaterThanOrEqual(150);
    for (const c of CUISINES)
      expect(realRecipes.filter((r) => r.cuisines.includes(c)).length, c).toBeGreaterThanOrEqual(2);
    for (const s of MEAL_SLOTS)
      expect(
        realRecipes.some((r) => r.mealSlots.includes(s)),
        s,
      ).toBe(true);
  });

  it('keeps estimated foods under 5 % and graded C', () => {
    const estimated = realFoods.filter((f) => f.quality.source === 'estimated');
    expect(estimated.length / realFoods.length).toBeLessThan(0.05);
    for (const f of estimated)
      expect([f.quality.grade, f.uncertaintyPct]).toEqual(['C', GRADE_UNCERTAINTY_PCT.C]);
  });

  it('offers high-protein, budget and no-onion-garlic recipes for every diet', () => {
    for (const diet of DIET_TYPES) {
      const mine = result.recipes.filter((r) => r.computed.dietType === diet);
      expect(
        mine.some((r) => r.perServing.proteinG >= 12),
        `${diet} high protein`,
      ).toBe(true);
      expect(
        mine.some((r) => r.computed.costTier === 1),
        `${diet} low cost`,
      ).toBe(true);
      expect(
        mine.some((r) => !r.computed.flags.includes('onion_garlic')),
        `${diet} no onion-garlic`,
      ).toBe(true);
    }
    expect(result.recipes.filter((r) => r.computed.jainFriendly).length).toBeGreaterThanOrEqual(20);
    expect(
      result.recipes.some((r) => r.computed.dietType === 'vegan' && r.computed.jainFriendly),
    ).toBe(true);
  });

  it('derives diet from ingredients (egg noodles, paneer, chicken)', () => {
    const by = new Map(result.recipes.map((r) => [r.recipe.slug, r.computed]));
    expect(by.get('chicken-curry')?.dietType).toBe('non_vegetarian');
    expect(by.get('egg-curry')?.dietType).toBe('eggetarian');
    expect(by.get('palak-paneer')?.dietType).toBe('vegetarian');
    expect(by.get('palak-paneer')?.allergens).toContain('milk');
    expect(by.get('toor-dal-tadka')?.dietType).toBe('vegan');
    expect(by.get('toor-dal-tadka')?.flags).toContain('onion_garlic');
    expect(by.get('jain-toor-dal')?.jainFriendly).toBe(true);
  });
});

describe('recipe computation (fixed values)', () => {
  it('sums ingredient nutrients and spreads them over the cooked yield', () => {
    const { problems, recipes } = checkNutritionContent([grain, oil], [recipe()]);
    expect(problems).toEqual([]);
    const [r] = recipes;
    // 100 g grain = 315 kcal, 10 g oil = 88.4 kcal → 403.4 kcal over 300 g cooked. The engine rounds
    // (whole kcal, 0.1 g): per 100 g = 134 kcal, 3.3 g protein, 5 g fat; a 150 g serving is 1.5×.
    expect(r!.computed.total.kcal).toBe(403);
    expect(r!.computed.rawGrams).toBe(110);
    expect(r!.computed.per100g.kcal).toBe(134);
    expect(r!.perServing.kcal).toBeCloseTo(201, 6);
    expect(r!.perServing.proteinG).toBeCloseTo(4.95, 6);
    expect(r!.perServing.fatG).toBeCloseTo(7.5, 6);
    expect(r!.computed.dietType).toBe('vegan');
  });

  it('reports unknown ingredients, bad yields and slug clashes', () => {
    const bad = [
      recipe({ slug: 'unknown', ingredients: [{ food: 'nope', grams: 10 }] }),
      recipe({ slug: 'yield', yieldServings: 4 }),
      recipe({ slug: 'grain' }),
      recipe({ slug: 'dry', cookedYieldGrams: 30, yieldServings: 0.2 }),
      recipe({ slug: 'tiny', ingredients: [{ food: 'oil', grams: 0.5 }], cookedYieldGrams: 300 }),
      recipe({
        slug: 'dup',
        ingredients: [
          { food: 'grain', grams: 50 },
          { food: 'grain', grams: 50 },
        ],
      }),
      recipe({
        slug: 'hindi',
        steps: [
          { en: 'a', hi: 'a' },
          { en: 'b', hi: 'ख' },
          { en: 'c', hi: 'ग' },
        ],
      }),
      recipe({
        slug: 'protein',
        tags: ['high_protein'],
        ingredients: [{ food: 'oil', grams: 30 }],
      }),
    ];
    const { problems } = checkNutritionContent([grain, oil], bad);
    const text = problems.join('\n');
    expect(text).toMatch(/unknown: unknown ingredients nope/);
    expect(text).toMatch(/yield: default serving 150 g × 4/);
    expect(text).toMatch(/grain: slug clashes with a food/);
    expect(text).toMatch(/dry: cooked yield 30 g is implausibly low/);
    expect(text).toMatch(/tiny: default serving is 2 kcal/);
    expect(text).toMatch(/dup: an ingredient is listed twice/);
    expect(text).toMatch(/hindi: every step needs Hindi/);
    expect(text).toMatch(/protein: tagged high_protein/);
  });

  it('flags duplicate food slugs and grade/uncertainty mismatches', () => {
    const { problems } = checkNutritionContent(
      [grain, grain, food({ slug: 'x', uncertaintyPct: 20 })],
      [],
    );
    expect(problems).toContain('foods: duplicate slug grain');
    expect(problems).toContain('x: uncertaintyPct must be 8 for grade A');
  });
});

describe('schemas', () => {
  it('require Hindi text and exactly one default serving', () => {
    expect(FoodContentSchema.safeParse(food()).success).toBe(true);
    expect(FoodContentSchema.safeParse(food({ name: { en: 'x' } as never })).success).toBe(false);
    expect(
      FoodContentSchema.safeParse(food({ servings: [{ ...serving, default: false }] })).success,
    ).toBe(false);
    expect(
      FoodContentSchema.safeParse(food({ servings: [serving, { ...serving, key: 'b' }] })).success,
    ).toBe(false);
  });

  it('reject unknown vocabulary and malformed slugs or aliases', () => {
    expect(FoodContentSchema.safeParse(food({ category: 'snack' as never })).success).toBe(false);
    expect(FoodContentSchema.safeParse(food({ slug: 'Bad Slug' })).success).toBe(false);
    expect(FoodContentSchema.safeParse(food({ aliases: ['Upper'] })).success).toBe(false);
    expect(RecipeContentSchema.safeParse(recipe({ cuisines: ['mughlai' as never] })).success).toBe(
      false,
    );
    expect(RecipeContentSchema.safeParse(recipe({ steps: [{ en: 'a', hi: 'क' }] })).success).toBe(
      false,
    );
  });

  it('a food source needs exactly one of usda or estimated', () => {
    const { per100g: _p, quality: _q, uncertaintyPct: _u, ...identity } = food();
    const usda = { fdcId: 1, expect: 'Rice' };
    const estimated = {
      per100g: food().per100g,
      basis: 'IFCT 2017 average',
      reference: 'IFCT 2017',
    };
    expect(FoodSourceSchema.safeParse({ ...identity, usda }).success).toBe(true);
    expect(FoodSourceSchema.safeParse({ ...identity, estimated }).success).toBe(true);
    expect(FoodSourceSchema.safeParse({ ...identity, usda, estimated }).success).toBe(false);
    expect(FoodSourceSchema.safeParse(identity).success).toBe(false);
  });
});

describe('food consistency rules', () => {
  const problems = (over: Partial<FoodContent>) => foodConsistencyProblems(food(over));

  it('accepts a consistent food', () => {
    expect(problems({})).toEqual([]);
  });

  it('enforces diet type from category and flags', () => {
    expect(problems({ category: 'poultry', jainFriendly: false })).toContain(
      'meat/fish must be non_vegetarian',
    );
    expect(problems({ flags: ['pork'], jainFriendly: false })).toContain(
      'beef/pork/fish flags require non_vegetarian',
    );
    expect(problems({ category: 'egg', dietType: 'vegetarian', jainFriendly: false })).toEqual(
      expect.arrayContaining(['eggs must carry the egg allergen', 'eggs are eggetarian']),
    );
    expect(problems({ allergens: ['milk'] })).toContain('milk/honey are not vegan');
    expect(problems({ category: 'dairy', dietType: 'vegetarian' })).toContain(
      'dairy must carry the milk allergen',
    );
    expect(
      problems({ category: 'fish', dietType: 'non_vegetarian', jainFriendly: false }),
    ).toContain('fish must carry the fish allergen');
  });

  it('enforces Jain rules and Devanagari names', () => {
    const jain = 'not Jain-friendly: roots, onion/garlic, mushroom, honey, egg or meat';
    expect(problems({ flags: ['onion_garlic'] })).toContain(jain);
    expect(problems({ flags: ['root_vegetable'] })).toContain(jain);
    expect(problems({ dietType: 'eggetarian', allergens: ['egg'] })).toContain(jain);
    expect(problems({ name: { en: 'Rice', hi: 'chawal' } })).toContain(
      'Hindi name must be in Devanagari',
    );
  });
});

describe('Atwater check', () => {
  const n = food().per100g;

  it('accepts consistent energy and rejects a mismatch', () => {
    expect(atwaterProblem('a', n)).toBeNull();
    expect(atwaterProblem('a', { ...n, kcal: 200 })).toMatch(/inconsistent with macros/);
  });

  it('exempt foods skip the energy check but not the macro sanity checks', () => {
    expect(atwaterProblem('spice', { ...n, kcal: 200 }, true)).toBeNull();
    expect(atwaterProblem('spice', { ...n, kcal: 200, fibreG: 70 }, true)).toMatch(/fibre exceeds/);
    expect(atwaterProblem('spice', { ...n, proteinG: 50, fatG: 50 }, true)).toMatch(
      /macros exceed/,
    );
  });

  it('allows dairy-style sugar a few tenths above carbohydrate by difference', () => {
    expect(
      atwaterProblem('milk', {
        kcal: 61,
        proteinG: 3.2,
        carbsG: 4.8,
        fatG: 3.3,
        fibreG: 0,
        sugarG: 5.1,
        sodiumMg: 43,
      }),
    ).toBeNull();
    expect(atwaterProblem('x', { ...n, sugarG: 61 })).toMatch(/sugar exceeds/);
  });
});
