import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ALLERGENS,
  applyMealSwap,
  buildMealPlan,
  sodiumLimit,
  buildShoppingList,
  computeRecipe,
  DIET_RESTRICTIONS,
  DIET_TYPES,
  dayProgress,
  dayTotals,
  entryFor,
  filterAllowed,
  forGrams,
  isAllowed,
  itemIssues,
  mealSwapCandidates,
  planRoles,
  rescaleMealItem,
  SLOTS_FOR_MEALS,
  validateMealPlan,
  type Allergen,
  type DietProfile,
  type DietRestriction,
  type DietType,
  type FoodCategory,
  type FoodFlag,
  type FoodInfo,
  type LibraryItem,
  type MealSlot,
  type Nutrients,
  type NutritionTargets,
  type RecipeInfo,
  type RecipeTag,
  type Serving,
} from '../../src/engine/index.js';
import { checkNutritionContent, toFoodInfo } from '../../src/modules/nutrition/content.js';

// -------------------------------------------------------------------------------------------------
// Synthetic library (test fixture, not real nutrition data)
// -------------------------------------------------------------------------------------------------

const n = (
  kcal: number,
  proteinG: number,
  carbsG: number,
  fatG: number,
  fibreG = 0,
  sodiumMg = 10,
  sugarG = 0,
): Nutrients => ({
  kcal,
  proteinG,
  carbsG,
  fatG,
  fibreG,
  sugarG,
  sodiumMg,
});

const g100: Serving = {
  key: '100g',
  label: { en: '100 g', hi: '100 ग्राम' },
  grams: 100,
  default: true,
};

function food(
  slug: string,
  category: FoodCategory,
  per100g: Nutrients,
  opts: {
    diet?: DietType;
    jain?: boolean;
    allergens?: Allergen[];
    flags?: FoodFlag[];
    serving?: Serving;
    cost?: 1 | 2 | 3;
  } = {},
): FoodInfo {
  return {
    kind: 'food',
    id: `f-${slug}`,
    slug,
    name: { en: slug, hi: slug },
    aliases: [],
    category,
    dietType: opts.diet ?? 'vegan',
    jainFriendly: opts.jain ?? true,
    allergens: opts.allergens ?? [],
    flags: opts.flags ?? [],
    per100g,
    servings: [opts.serving ?? g100],
    uncertaintyPct: 10,
    costTier: opts.cost ?? 1,
    quality: { source: 'USDA_SR', grade: 'A' },
  };
}

// Ingredients (raw; only used inside recipes)
const ING = [
  food('atta', 'cereal', n(340, 13, 72, 2.5, 11, 2), { allergens: ['gluten'] }),
  food('rice-raw', 'cereal', n(360, 7, 79, 0.7, 1.3, 5)),
  food('jowar-flour', 'millet', n(350, 10, 73, 3.5, 7, 6)),
  food('semolina', 'cereal', n(360, 12.7, 73, 1, 3.9, 1), { allergens: ['gluten'] }),
  food('poha-raw', 'cereal', n(350, 6.6, 77, 1.2, 2, 8)),
  food('moong-dal', 'pulse', n(348, 24, 63, 1.2, 16, 15)),
  food('toor-dal', 'pulse', n(343, 22, 63, 1.5, 15, 17)),
  food('chickpeas', 'pulse', n(364, 19, 61, 6, 17, 24)),
  food('besan', 'pulse', n(387, 22, 58, 6.7, 11, 64)),
  food('urad-dal', 'pulse', n(341, 25, 59, 1.6, 18, 38)),
  food('potato', 'root_tuber', n(77, 2, 17, 0.1, 2.2, 6), {
    jain: false,
    flags: ['root_vegetable'],
  }),
  food('onion', 'vegetable', n(40, 1.1, 9.3, 0.1, 1.7, 4), {
    jain: false,
    flags: ['onion_garlic', 'root_vegetable'],
  }),
  food('garlic', 'spice_condiment', n(149, 6.4, 33, 0.5, 2.1, 17), {
    jain: false,
    flags: ['onion_garlic'],
  }),
  food('tomato', 'vegetable', n(18, 0.9, 3.9, 0.2, 1.2, 5)),
  food('spinach', 'leafy_vegetable', n(23, 2.9, 3.6, 0.4, 2.2, 79)),
  food('lauki', 'vegetable', n(14, 0.6, 3.4, 0, 0.5, 2)),
  food('mushroom', 'vegetable', n(22, 3.1, 3.3, 0.3, 1, 5), { jain: false, flags: ['mushroom'] }),
  food('oil', 'oil_fat', n(884, 0, 0, 100, 0, 0)),
  food('ghee', 'oil_fat', n(900, 0.3, 0, 99.5, 0, 2), { diet: 'vegetarian', allergens: ['milk'] }),
  food('mustard-seeds', 'spice_condiment', n(508, 26, 28, 36, 12, 13), { allergens: ['mustard'] }),
  food('peanuts', 'nut_seed', n(567, 26, 16, 49, 8.5, 18), {
    allergens: ['peanut'],
    serving: { key: 'handful', label: { en: 'handful', hi: 'मुट्ठी' }, grams: 30, default: true },
  }),
  food('salt', 'spice_condiment', n(0, 0, 0, 0, 0, 38758)),
  food('sugar', 'sugar_sweet', n(387, 0, 100, 0, 0, 1), { flags: ['added_sugar'] }),
  food('soya-chunks', 'pulse', n(345, 52, 33, 0.5, 13, 3), { allergens: ['soy'] }),
  food('tofu', 'pulse', n(76, 8, 1.9, 4.8, 0.3, 7), { allergens: ['soy'] }),
  food('chicken-raw', 'poultry', n(120, 22.5, 0, 2.6, 0, 45), {
    diet: 'non_vegetarian',
    jain: false,
    flags: ['raw_or_undercooked'],
    cost: 2,
  }),
  food('fish-raw', 'fish', n(97, 20, 0, 1.7, 0, 60), {
    diet: 'non_vegetarian',
    jain: false,
    allergens: ['fish'],
    flags: ['raw_or_undercooked'],
    cost: 2,
  }),
  food('tuna-raw', 'fish', n(144, 23, 0, 4.9, 0, 50), {
    diet: 'non_vegetarian',
    jain: false,
    allergens: ['fish'],
    flags: ['raw_or_undercooked', 'high_mercury_fish'],
    cost: 3,
  }),
  food('pork-raw', 'meat', n(242, 27, 0, 14, 0, 62), {
    diet: 'non_vegetarian',
    jain: false,
    flags: ['pork', 'non_halal_meat', 'raw_or_undercooked'],
    cost: 2,
  }),
  food('egg-raw', 'egg', n(143, 12.6, 0.7, 9.5, 0, 142), {
    diet: 'eggetarian',
    jain: false,
    allergens: ['egg'],
    flags: ['raw_or_undercooked'],
  }),
  food('sesame', 'nut_seed', n(573, 17.7, 23, 49.7, 11.8, 11), { allergens: ['sesame'] }),
  food('makhana', 'nut_seed', n(350, 9.7, 77, 0.1, 14.5, 1)),
  food('lemon', 'fruit', n(29, 1.1, 9.3, 0.3, 2.8, 2)),
];

const katori = (grams = 150): Serving => ({
  key: 'katori',
  label: { en: '1 katori', hi: '1 कटोरी' },
  grams,
  default: true,
});
const piece = (grams: number): Serving => ({
  key: 'piece',
  label: { en: '1 piece', hi: '1 पीस' },
  grams,
  default: true,
});

// Ready-to-eat foods (plannable directly)
const READY = [
  food('banana', 'fruit', n(89, 1.1, 23, 0.3, 2.6, 1), { serving: piece(120) }),
  food('apple', 'fruit', n(52, 0.3, 14, 0.2, 2.4, 1), { serving: piece(180), cost: 2 }),
  food('papaya', 'fruit', n(43, 0.5, 11, 0.3, 1.7, 8), { serving: katori(150) }),
  food('curd', 'dairy', n(61, 3.5, 4.7, 3.3, 0, 46), {
    diet: 'vegetarian',
    allergens: ['milk'],
    flags: ['lactose'],
    serving: katori(150),
  }),
  food('milk', 'dairy', n(61, 3.2, 4.8, 3.3, 0, 43), {
    diet: 'vegetarian',
    allergens: ['milk'],
    flags: ['lactose'],
    serving: { key: 'glass', label: { en: '1 glass', hi: '1 गिलास' }, grams: 200, default: true },
  }),
  food('paneer', 'dairy', n(296, 19, 3.6, 22, 0, 22), {
    diet: 'vegetarian',
    allergens: ['milk'],
    flags: ['lactose'],
    serving: piece(50),
    cost: 2,
  }),
  food('boiled-egg', 'egg', n(155, 12.6, 1.1, 10.6, 0, 124), {
    diet: 'eggetarian',
    jain: false,
    allergens: ['egg'],
    serving: piece(50),
  }),
  food('almonds', 'nut_seed', n(579, 21, 22, 50, 12.5, 1), {
    allergens: ['tree_nut'],
    serving: { key: 'handful', label: { en: 'handful', hi: 'मुट्ठी' }, grams: 25, default: true },
    cost: 3,
  }),
  food('roasted-chana-ready', 'nut_seed', n(369, 21, 58, 6, 17, 30), {
    serving: { key: 'handful', label: { en: 'handful', hi: 'मुट्ठी' }, grams: 40, default: true },
  }),
  food('coconut-water', 'beverage', n(19, 0.7, 3.7, 0.2, 1.1, 105), {
    serving: { key: 'glass', label: { en: '1 glass', hi: '1 गिलास' }, grams: 240, default: true },
  }),
  food('beer', 'beverage', n(43, 0.5, 3.6, 0, 0, 4), {
    flags: ['alcohol'],
    serving: { key: 'glass', label: { en: '1 glass', hi: '1 गिलास' }, grams: 330, default: true },
  }),
  food('raw-egg-shake', 'egg', n(143, 12.6, 0.7, 9.5, 0, 142), {
    diet: 'eggetarian',
    jain: false,
    allergens: ['egg'],
    flags: ['raw_or_undercooked'],
  }),
];

const FOODS = new Map([...ING, ...READY].map((f) => [f.id, f]));
const bySlug = (slug: string) => {
  const f = [...FOODS.values()].find((x) => x.slug === slug);
  if (!f) throw new Error(`fixture food ${slug}`);
  return f;
};

interface RecipeSpec {
  slug: string;
  role: RecipeInfo['role'];
  slots: MealSlot[];
  ing: [string, number][];
  yield: number;
  servingGrams: number;
  servingKey?: string;
  cuisines?: RecipeInfo['cuisines'];
  tags?: RecipeTag[];
}

function recipe(spec: RecipeSpec): RecipeInfo {
  const ingredients = spec.ing.map(([slug, grams]) => ({ foodId: bySlug(slug).id, grams }));
  const c = computeRecipe(ingredients, spec.yield, FOODS);
  return {
    kind: 'recipe',
    id: `r-${spec.slug}`,
    slug: spec.slug,
    name: { en: spec.slug, hi: spec.slug },
    aliases: [],
    dietType: c.dietType,
    jainFriendly: c.jainFriendly,
    allergens: c.allergens,
    flags: c.flags.filter((f) => f !== 'raw_or_undercooked'), // cooked
    per100g: c.per100g,
    servings: [
      {
        key: spec.servingKey ?? 'katori',
        label: { en: 'serving', hi: 'सर्विंग' },
        grams: spec.servingGrams,
        default: true,
      },
    ],
    uncertaintyPct: c.uncertaintyPct,
    costTier: c.costTier,
    cuisines: spec.cuisines ?? ['north_indian'],
    mealSlots: spec.slots,
    tags: spec.tags ?? [],
    ingredients,
    cookedYieldGrams: spec.yield,
    yieldServings: Math.round(spec.yield / spec.servingGrams),
    prepMinutes: 20,
    role: spec.role,
  };
}

const LD: MealSlot[] = ['lunch', 'dinner'];
const BF: MealSlot[] = ['breakfast'];
const SN: MealSlot[] = ['mid_morning', 'evening_snack'];

const RECIPES: RecipeInfo[] = [
  // Staples
  recipe({
    slug: 'roti',
    role: 'staple',
    slots: LD,
    ing: [
      ['atta', 300],
      ['oil', 10],
    ],
    yield: 450,
    servingGrams: 40,
    servingKey: 'piece',
  }),
  recipe({
    slug: 'steamed-rice',
    role: 'staple',
    slots: LD,
    ing: [['rice-raw', 200]],
    yield: 600,
    servingGrams: 150,
  }),
  recipe({
    slug: 'jowar-roti',
    role: 'staple',
    slots: LD,
    ing: [['jowar-flour', 300]],
    yield: 420,
    servingGrams: 45,
    servingKey: 'piece',
    cuisines: ['maharashtrian'],
  }),
  // Mains
  recipe({
    slug: 'dal-tadka',
    role: 'main',
    slots: LD,
    ing: [
      ['toor-dal', 200],
      ['onion', 80],
      ['garlic', 10],
      ['tomato', 100],
      ['ghee', 20],
      ['mustard-seeds', 3],
      ['salt', 8],
    ],
    yield: 1200,
    servingGrams: 150,
  }),
  recipe({
    slug: 'jain-moong-dal',
    role: 'main',
    slots: LD,
    ing: [
      ['moong-dal', 200],
      ['tomato', 100],
      ['oil', 15],
      ['salt', 6],
    ],
    yield: 1100,
    servingGrams: 150,
    cuisines: ['gujarati'],
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'lauki-chana',
    role: 'main',
    slots: LD,
    ing: [
      ['lauki', 400],
      ['toor-dal', 100],
      ['tomato', 80],
      ['oil', 15],
      ['salt', 6],
    ],
    yield: 900,
    servingGrams: 150,
    cuisines: ['north_indian'],
  }),
  recipe({
    slug: 'chana-masala',
    role: 'main',
    slots: LD,
    ing: [
      ['chickpeas', 250],
      ['onion', 150],
      ['garlic', 10],
      ['tomato', 200],
      ['oil', 25],
      ['salt', 8],
    ],
    yield: 1100,
    servingGrams: 150,
    cuisines: ['punjabi'],
  }),
  recipe({
    slug: 'aloo-sabzi',
    role: 'main',
    slots: LD,
    ing: [
      ['potato', 500],
      ['mustard-seeds', 4],
      ['oil', 20],
      ['salt', 6],
    ],
    yield: 520,
    servingGrams: 130,
  }),
  recipe({
    slug: 'palak-tofu',
    role: 'main',
    slots: LD,
    ing: [
      ['spinach', 400],
      ['tofu', 300],
      ['oil', 20],
      ['salt', 6],
    ],
    yield: 700,
    servingGrams: 150,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'soya-curry',
    role: 'main',
    slots: LD,
    ing: [
      ['soya-chunks', 150],
      ['onion', 100],
      ['tomato', 150],
      ['oil', 20],
      ['salt', 7],
    ],
    yield: 900,
    servingGrams: 150,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'paneer-masala',
    role: 'main',
    slots: LD,
    ing: [
      ['paneer', 300],
      ['tomato', 250],
      ['oil', 20],
      ['salt', 6],
    ],
    yield: 650,
    servingGrams: 150,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'mushroom-matar',
    role: 'main',
    slots: LD,
    ing: [
      ['mushroom', 300],
      ['tomato', 150],
      ['oil', 20],
      ['salt', 5],
    ],
    yield: 500,
    servingGrams: 150,
  }),
  recipe({
    slug: 'egg-curry',
    role: 'main',
    slots: LD,
    ing: [
      ['egg-raw', 300],
      ['onion', 100],
      ['tomato', 150],
      ['oil', 20],
      ['salt', 6],
    ],
    yield: 600,
    servingGrams: 150,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'chicken-curry',
    role: 'main',
    slots: LD,
    ing: [
      ['chicken-raw', 500],
      ['onion', 150],
      ['tomato', 150],
      ['oil', 30],
      ['salt', 8],
    ],
    yield: 800,
    servingGrams: 150,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'fish-curry',
    role: 'main',
    slots: LD,
    ing: [
      ['fish-raw', 500],
      ['tomato', 150],
      ['oil', 25],
      ['salt', 8],
    ],
    yield: 700,
    servingGrams: 150,
    cuisines: ['bengali', 'kerala'],
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'tuna-curry',
    role: 'main',
    slots: LD,
    ing: [
      ['tuna-raw', 400],
      ['tomato', 150],
      ['oil', 20],
      ['salt', 6],
    ],
    yield: 600,
    servingGrams: 150,
    cuisines: ['goan'],
  }),
  recipe({
    slug: 'pork-vindaloo',
    role: 'main',
    slots: LD,
    ing: [
      ['pork-raw', 500],
      ['onion', 100],
      ['oil', 30],
      ['salt', 8],
    ],
    yield: 650,
    servingGrams: 150,
    cuisines: ['goan'],
  }),
  // Complete dishes
  recipe({
    slug: 'veg-khichdi',
    role: 'complete',
    slots: ['lunch', 'dinner'],
    ing: [
      ['rice-raw', 150],
      ['moong-dal', 100],
      ['tomato', 80],
      ['oil', 15],
      ['salt', 6],
    ],
    yield: 900,
    servingGrams: 250,
    cuisines: ['gujarati'],
  }),
  recipe({
    slug: 'chicken-biryani',
    role: 'complete',
    slots: LD,
    ing: [
      ['rice-raw', 300],
      ['chicken-raw', 400],
      ['onion', 150],
      ['oil', 40],
      ['salt', 10],
    ],
    yield: 1500,
    servingGrams: 300,
    cuisines: ['andhra_telangana'],
    tags: ['high_protein'],
  }),
  // Breakfast
  recipe({
    slug: 'poha',
    role: 'complete',
    slots: BF,
    ing: [
      ['poha-raw', 150],
      ['onion', 60],
      ['peanuts', 20],
      ['mustard-seeds', 3],
      ['oil', 10],
      ['salt', 3],
    ],
    yield: 400,
    servingGrams: 150,
    cuisines: ['maharashtrian'],
  }),
  recipe({
    slug: 'upma',
    role: 'complete',
    slots: BF,
    ing: [
      ['semolina', 150],
      ['onion', 50],
      ['mustard-seeds', 3],
      ['oil', 15],
      ['salt', 3],
    ],
    yield: 450,
    servingGrams: 150,
    cuisines: ['south_indian'],
  }),
  recipe({
    slug: 'idli',
    role: 'complete',
    slots: BF,
    ing: [
      ['rice-raw', 200],
      ['urad-dal', 100],
      ['salt', 4],
    ],
    yield: 700,
    servingGrams: 120,
    cuisines: ['south_indian', 'tamil'],
  }),
  recipe({
    slug: 'besan-chilla',
    role: 'complete',
    slots: BF,
    ing: [
      ['besan', 150],
      ['tomato', 60],
      ['oil', 15],
      ['salt', 3],
    ],
    yield: 350,
    servingGrams: 120,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'moong-cheela',
    role: 'complete',
    slots: BF,
    ing: [
      ['moong-dal', 150],
      ['oil', 12],
      ['salt', 3],
    ],
    yield: 380,
    servingGrams: 120,
    cuisines: ['north_indian'],
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'egg-bhurji',
    role: 'complete',
    slots: BF,
    ing: [
      ['egg-raw', 200],
      ['onion', 50],
      ['oil', 10],
      ['salt', 3],
    ],
    yield: 230,
    servingGrams: 115,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'jowar-upma',
    role: 'complete',
    slots: BF,
    ing: [
      ['jowar-flour', 120],
      ['tomato', 60],
      ['oil', 10],
      ['salt', 3],
    ],
    yield: 400,
    servingGrams: 150,
    cuisines: ['maharashtrian'],
  }),
  // Snacks and drinks
  recipe({
    slug: 'roasted-chana',
    role: 'snack',
    slots: SN,
    ing: [
      ['chickpeas', 100],
      ['salt', 1],
    ],
    yield: 100,
    servingGrams: 30,
    servingKey: 'handful',
  }),
  recipe({
    slug: 'sprouts-chaat',
    role: 'snack',
    slots: SN,
    ing: [
      ['moong-dal', 100],
      ['onion', 30],
      ['tomato', 50],
      ['lemon', 10],
      ['salt', 2],
    ],
    yield: 320,
    servingGrams: 100,
    tags: ['high_protein', 'no_cook'],
  }),
  recipe({
    slug: 'makhana-roast',
    role: 'snack',
    slots: SN,
    ing: [
      ['makhana', 60],
      ['oil', 5],
      ['salt', 1],
    ],
    yield: 65,
    servingGrams: 25,
    servingKey: 'handful',
  }),
  recipe({
    slug: 'peanut-chikki',
    role: 'snack',
    slots: SN,
    ing: [
      ['peanuts', 100],
      ['sugar', 80],
    ],
    yield: 170,
    servingGrams: 25,
    servingKey: 'piece',
  }),
  recipe({
    slug: 'til-ladoo',
    role: 'snack',
    slots: SN,
    ing: [
      ['sesame', 100],
      ['sugar', 60],
    ],
    yield: 150,
    servingGrams: 20,
    servingKey: 'piece',
  }),
  recipe({
    slug: 'chaas',
    role: 'drink',
    slots: SN,
    ing: [
      ['curd', 150],
      ['salt', 1],
    ],
    yield: 300,
    servingGrams: 200,
    servingKey: 'glass',
  }),
  recipe({
    slug: 'haldi-doodh',
    role: 'drink',
    slots: ['bedtime', 'evening_snack'],
    ing: [['milk', 200]],
    yield: 200,
    servingGrams: 200,
    servingKey: 'glass',
  }),
  recipe({
    slug: 'nimbu-pani',
    role: 'drink',
    slots: SN,
    ing: [
      ['lemon', 30],
      ['sugar', 15],
      ['salt', 1],
    ],
    yield: 250,
    servingGrams: 250,
    servingKey: 'glass',
  }),
  // Sides
  recipe({
    slug: 'cucumber-raita',
    role: 'side',
    slots: LD,
    ing: [
      ['curd', 200],
      ['salt', 1],
    ],
    yield: 220,
    servingGrams: 100,
  }),
  recipe({
    slug: 'kachumber',
    role: 'side',
    slots: LD,
    ing: [
      ['onion', 60],
      ['tomato', 120],
      ['lemon', 10],
      ['salt', 1],
    ],
    yield: 180,
    servingGrams: 80,
    tags: ['no_cook'],
  }),
  recipe({
    slug: 'sprouts-salad',
    role: 'side',
    slots: [...LD, 'breakfast'],
    ing: [
      ['moong-dal', 80],
      ['tomato', 40],
      ['lemon', 10],
      ['salt', 1],
    ],
    yield: 250,
    servingGrams: 80,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'tofu-tikka',
    role: 'side',
    slots: [...LD, 'breakfast'],
    ing: [
      ['tofu', 300],
      ['oil', 10],
      ['salt', 2],
    ],
    yield: 280,
    servingGrams: 100,
    tags: ['high_protein'],
  }),
  recipe({
    slug: 'mango-pickle',
    role: 'side',
    slots: LD,
    ing: [
      ['oil', 50],
      ['salt', 30],
      ['mustard-seeds', 10],
    ],
    yield: 150,
    servingGrams: 15,
  }),
];

const LIBRARY: LibraryItem[] = [...FOODS.values(), ...RECIPES];
const LIB_MAP = new Map(LIBRARY.map((i) => [i.id, i]));

const baseProfile: DietProfile = {
  dietType: 'non_vegetarian',
  jain: false,
  allergies: [],
  restrictions: [],
  cuisines: [],
  budget: 'high',
  mealsPerDay: 4,
  dislikedItemIds: [],
  constraintTags: [],
};

function targetsFor(kcal: number): NutritionTargets {
  return {
    kcal,
    kcalRange: { min: Math.round(kcal * 0.93), max: Math.round(kcal * 1.07) },
    proteinG: Math.round(kcal * 0.045),
    carbsG: Math.round((kcal * 0.5) / 4),
    fatG: Math.round((kcal * 0.28) / 9),
    fibreG: 25,
    waterMl: 2500,
  };
}

const plan = (profile: Partial<DietProfile> = {}, kcal = 2000, seed = 'user-1:2027-01-04') =>
  buildMealPlan({
    profile: { ...baseProfile, ...profile },
    targets: targetsFor(kcal),
    library: LIBRARY,
    weekStart: '2027-01-04',
    seed,
  });

const allItems = (p: ReturnType<typeof plan>) =>
  p.days.flatMap((d) => d.meals.flatMap((m) => m.items));

// -------------------------------------------------------------------------------------------------

describe('eligibility', () => {
  const chickenCurry = LIB_MAP.get('r-chicken-curry')!;
  const dal = LIB_MAP.get('r-dal-tadka')!;

  it('blocks diets above the user’s, allergens, Jain, restrictions and pregnancy flags', () => {
    expect(itemIssues(chickenCurry, { ...baseProfile, dietType: 'vegetarian' }).safety).toEqual([
      { kind: 'diet', itemDiet: 'non_vegetarian', userDiet: 'vegetarian' },
    ]);
    expect(itemIssues(dal, { ...baseProfile, allergies: ['milk', 'mustard'] }).safety).toEqual([
      { kind: 'allergen', allergens: ['milk', 'mustard'] },
    ]);
    expect(itemIssues(dal, { ...baseProfile, jain: true }).safety).toContainEqual({
      kind: 'not_jain',
    });
    expect(
      itemIssues(dal, { ...baseProfile, restrictions: ['no_onion_garlic'] }).safety,
    ).toContainEqual({
      kind: 'restriction',
      restriction: 'no_onion_garlic',
    });
    expect(
      isAllowed(LIB_MAP.get('r-roti')!, { ...baseProfile, restrictions: ['gluten_free'] }),
    ).toBe(false);
    expect(
      isAllowed(LIB_MAP.get('r-mango-pickle')!, { ...baseProfile, restrictions: ['low_salt'] }),
    ).toBe(false);
    expect(
      isAllowed(LIB_MAP.get('r-pork-vindaloo')!, { ...baseProfile, restrictions: ['halal_only'] }),
    ).toBe(false);
    expect(
      isAllowed(LIB_MAP.get('f-paneer')!, { ...baseProfile, restrictions: ['lactose_free'] }),
    ).toBe(false);
    expect(
      isAllowed(LIB_MAP.get('r-mushroom-matar')!, {
        ...baseProfile,
        restrictions: ['no_mushroom'],
      }),
    ).toBe(false);
    const pregnant = { ...baseProfile, constraintTags: ['pregnancy_safe_only' as const] };
    expect(itemIssues(LIB_MAP.get('r-tuna-curry')!, pregnant).safety).toEqual([
      { kind: 'pregnancy', flags: ['high_mercury_fish'] },
    ]);
    expect(isAllowed(LIB_MAP.get('f-raw-egg-shake')!, pregnant)).toBe(false);
    expect(isAllowed(LIB_MAP.get('r-tuna-curry')!, baseProfile)).toBe(true);
  });

  it('never allows alcohol, and treats dislikes and budget as preferences', () => {
    expect(itemIssues(LIB_MAP.get('f-beer')!, baseProfile).safety).toEqual([{ kind: 'alcohol' }]);
    const issues = itemIssues(LIB_MAP.get('f-almonds')!, {
      ...baseProfile,
      budget: 'low',
      dislikedItemIds: ['f-almonds'],
    });
    expect(issues.safety).toEqual([]);
    expect(issues.preference).toEqual([
      { kind: 'disliked' },
      { kind: 'over_budget', costTier: 3, maxCostTier: 1 },
    ]);
    expect(
      filterAllowed(LIBRARY, { ...baseProfile, dietType: 'vegan' }).every(
        (i) => i.dietType === 'vegan',
      ),
    ).toBe(true);
  });

  it('derives recipe diet, allergens and Jain status from ingredients', () => {
    expect(dal.dietType).toBe('vegetarian'); // ghee
    expect(dal.allergens).toEqual(['milk', 'mustard']);
    expect(dal.jainFriendly).toBe(false);
    expect(LIB_MAP.get('r-jain-moong-dal')!.jainFriendly).toBe(true);
    expect(planRoles(LIB_MAP.get('f-moong-dal')!)).toEqual([]); // raw pulses only via recipes
    expect(planRoles(LIB_MAP.get('f-chicken-raw')!)).toEqual([]);
    expect(planRoles(LIB_MAP.get('f-banana')!)).toEqual(['snack', 'side']);
  });
});

describe('meal planner', () => {
  it('builds 7 days with every slot filled, near the calorie target, from safe items', () => {
    const p = plan({ dietType: 'vegetarian', allergies: ['peanut'], mealsPerDay: 5 });
    expect(p.days).toHaveLength(7);
    expect(p.days.map((d) => d.localDate)).toEqual([
      '2027-01-04',
      '2027-01-05',
      '2027-01-06',
      '2027-01-07',
      '2027-01-08',
      '2027-01-09',
      '2027-01-10',
    ]);
    for (const day of p.days) {
      expect(day.meals.map((m) => m.slot)).toEqual(SLOTS_FOR_MEALS[5]);
      for (const meal of day.meals) expect(meal.items.length).toBeGreaterThan(0);
      expect(Math.abs(day.totals.kcal - 2000)).toBeLessThanOrEqual(200);
    }
    for (const it of allItems(p)) {
      const item = LIB_MAP.get(it.itemId)!;
      expect(item.dietType === 'non_vegetarian' || item.dietType === 'eggetarian').toBe(false);
      expect(item.allergens).not.toContain('peanut');
      expect([0.5, 1, 1.5, 2, 2.5, 3]).toContain(it.quantity);
    }
  });

  it('pairs a main with a staple (or serves a complete dish) at lunch and dinner', () => {
    const p = plan();
    for (const day of p.days) {
      for (const meal of day.meals.filter((m) => m.slot === 'lunch' || m.slot === 'dinner')) {
        const roles = meal.items.map((it) => planRoles(LIB_MAP.get(it.itemId)!)[0]);
        expect(
          roles.includes('complete') || (roles.includes('main') && roles.includes('staple')),
        ).toBe(true);
      }
    }
  });

  it('keeps dishes varied: never the same main on consecutive days, at most twice per slot', () => {
    const p = plan({ mealsPerDay: 6 });
    const uses = new Map<string, number[]>();
    p.days.forEach((day, d) => {
      day.meals.forEach((m) => {
        m.items.forEach((it) => {
          const item = LIB_MAP.get(it.itemId)!;
          if (item.kind !== 'recipe' || !['main', 'complete', 'snack'].includes(item.role)) return;
          uses.set(`${it.itemId}|${m.slot}`, [...(uses.get(`${it.itemId}|${m.slot}`) ?? []), d]);
        });
      });
    });
    if (!p.notes.some((x) => x.code === 'variety_relaxed')) {
      for (const days of uses.values()) {
        expect(days.length).toBeLessThanOrEqual(2);
        for (let i = 1; i < days.length; i++) expect(days[i]! - days[i - 1]!).toBeGreaterThan(1);
      }
    }
  });

  it('prefers the user’s cuisines', () => {
    const p = plan({ dietType: 'vegetarian', cuisines: ['south_indian'] });
    const breakfasts = p.days.map(
      (d) => d.meals.find((m) => m.slot === 'breakfast')!.items[0]!.itemId,
    );
    expect(
      breakfasts.filter((id) => ['r-idli', 'r-upma'].includes(id)).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('tops up protein when a day falls short', () => {
    const p = plan({ dietType: 'vegetarian' }, 2400);
    for (const day of p.days) {
      const short = day.totals.proteinG < targetsFor(2400).proteinG * 0.9;
      expect(short).toBe(
        p.notes.some((x) => x.code === 'protein_below_target' && x.localDate === day.localDate),
      );
    }
    const proteinRich = allItems(p).filter((it) => {
      const item = LIB_MAP.get(it.itemId)!;
      return (item.per100g.proteinG * 4) / item.per100g.kcal >= 0.2;
    });
    expect(proteinRich.length).toBeGreaterThan(7);
  });

  it('is deterministic and independent of library order; the seed changes the choice', () => {
    const a = plan();
    const reversed = buildMealPlan({
      profile: baseProfile,
      targets: targetsFor(2000),
      library: [...LIBRARY].reverse(),
      weekStart: '2027-01-04',
      seed: 'user-1:2027-01-04',
    });
    expect(reversed).toEqual(a);
    expect(plan()).toEqual(a);
    expect(plan({}, 2000, 'user-2:2027-01-04')).not.toEqual(a);
  });

  it('relaxes dislikes rather than leaving a slot empty, and says so', () => {
    const snackIds = LIBRARY.filter((i) =>
      planRoles(i).some((r) => r === 'snack' || r === 'drink'),
    ).map((i) => i.id);
    const p = plan({ dislikedItemIds: snackIds });
    expect(p.notes.some((x) => x.code === 'dislikes_relaxed')).toBe(true);
    for (const day of p.days)
      for (const meal of day.meals) expect(meal.items.length).toBeGreaterThan(0);
  });

  it('reports a slot it cannot fill instead of failing', () => {
    const tiny = LIBRARY.filter(
      (i) => i.kind === 'recipe' && (i.role === 'main' || i.role === 'staple'),
    );
    const p = buildMealPlan({
      profile: baseProfile,
      targets: targetsFor(2000),
      library: tiny,
      weekStart: '2027-01-04',
      seed: 's',
    });
    expect(p.notes.filter((x) => x.code === 'slot_unfilled').map((x) => x.slot)).toContain(
      'breakfast',
    );
  });

  it('keeps every main meal at ≥ 15 g carbohydrate with hypoglycaemia caution', () => {
    const p = plan({ constraintTags: ['hypoglycaemia_caution'], mealsPerDay: 3 }, 1400);
    for (const day of p.days) {
      for (const meal of day.meals) expect(meal.totals.carbsG).toBeGreaterThanOrEqual(15);
    }
  });
});

describe('meal plan validator', () => {
  const targets = targetsFor(2000);

  it('accepts planner output and recomputes totals', () => {
    const p = plan();
    const v = validateMealPlan(p, baseProfile, targets, LIB_MAP);
    expect(v.errors).toEqual([]);
    expect(v.dayTotals.map((t) => t.kcal)).toEqual(p.days.map((d) => d.totals.kcal));
  });

  it('flags unknown and unsafe items, bad quantities and servings, empty slots and low days', () => {
    const custom = {
      days: [
        {
          meals: [
            {
              slot: 'breakfast' as const,
              items: [{ itemId: 'nope', servingKey: 'katori', quantity: 1 }],
            },
            {
              slot: 'lunch' as const,
              items: [{ itemId: 'r-chicken-curry', servingKey: 'katori', quantity: 1 }],
            },
            {
              slot: 'lunch' as const,
              items: [{ itemId: 'r-roti', servingKey: 'piece', quantity: 0 }],
            },
            {
              slot: 'dinner' as const,
              items: [{ itemId: 'r-roti', servingKey: 'plate', quantity: 1 }],
            },
            { slot: 'evening_snack' as const, items: [] },
          ],
        },
      ],
    };
    const v = validateMealPlan(
      custom,
      { ...baseProfile, dietType: 'vegetarian', constraintTags: ['no_fasting'] },
      targets,
      LIB_MAP,
    );
    expect(v.valid).toBe(false);
    expect(v.errors.map((e) => e.code).sort()).toEqual(
      [
        'day_below_floor',
        'item_unknown',
        'item_unsafe',
        'quantity_invalid',
        'serving_unknown',
        'slot_duplicate',
        'slot_empty',
      ].sort(),
    );
    expect(v.errors.find((e) => e.code === 'item_unsafe')?.params).toEqual({
      item: 'chicken-curry',
      reasons: ['diet'],
    });
  });

  it('warns on dislikes, budget, sodium, fibre and repeats', () => {
    const day = (itemId: string, servingKey: string, quantity: number) => ({
      meals: [
        { slot: 'breakfast' as const, items: [{ itemId, servingKey, quantity }] },
        {
          slot: 'lunch' as const,
          items: [{ itemId: 'r-mango-pickle', servingKey: 'katori', quantity: 3 }],
        },
      ],
    });
    const p = { days: [1, 2, 3].map(() => day('f-almonds', 'handful', 2)) };
    const v = validateMealPlan(
      p,
      { ...baseProfile, budget: 'low', dislikedItemIds: ['f-almonds'], mealsPerDay: 3 },
      targets,
      LIB_MAP,
    );
    const codes = new Set(v.warnings.map((w) => w.code));
    for (const c of [
      'item_disliked',
      'over_budget',
      'sodium_high',
      'fibre_below_target',
      'slot_missing',
    ]) {
      expect(codes).toContain(c);
    }
    expect(v.errors.map((e) => e.code)).toContain('day_below_floor'); // ~300 kcal days
    const repeated = validateMealPlan(
      {
        days: [1, 2, 3].map(() => ({
          meals: [
            {
              slot: 'lunch' as const,
              items: [{ itemId: 'r-dal-tadka', servingKey: 'katori', quantity: 1 }],
            },
          ],
        })),
      },
      baseProfile,
      targets,
      LIB_MAP,
    );
    expect(repeated.warnings.map((w) => w.code)).toContain('recipe_repeated');
  });
});

describe('swaps and portion edits', () => {
  it('finds alternatives within ±10% kcal and the protein tolerance, safe and same role', () => {
    const p = plan({ dietType: 'vegetarian' });
    const profile = { ...baseProfile, dietType: 'vegetarian' as const };
    let checked = 0;
    for (const day of p.days) {
      for (const meal of day.meals) {
        meal.items.forEach((it) => {
          const original = LIB_MAP.get(it.itemId)!;
          const cands = mealSwapCandidates(it, original, {
            profile,
            slot: meal.slot,
            library: LIBRARY,
          });
          for (const c of cands) {
            checked++;
            expect(Math.abs(c.planned.nutrients.kcal - it.nutrients.kcal)).toBeLessThanOrEqual(
              it.nutrients.kcal * 0.1 + 1,
            );
            expect(
              Math.abs(c.planned.nutrients.proteinG - it.nutrients.proteinG),
            ).toBeLessThanOrEqual(Math.max(it.nutrients.proteinG * 0.1, 5) + 0.2);
            expect(isAllowed(c.item, profile)).toBe(true);
            expect(planRoles(c.item).some((r) => planRoles(original).includes(r))).toBe(true);
            expect(c.item.id).not.toBe(it.itemId);
          }
          for (let i = 1; i < cands.length; i++) {
            expect(Math.round(cands[i]!.distance * 100)).toBeGreaterThanOrEqual(
              Math.round(cands[i - 1]!.distance * 100),
            );
          }
        });
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('applies a swap and a portion change with recomputed totals', () => {
    const targets = targetsFor(2000);
    const p = plan();
    const day = p.days[0]!;
    const lunch = day.meals.find((m) => m.slot === 'lunch')!;
    const first = lunch.items[0]!;
    const cand = mealSwapCandidates(first, LIB_MAP.get(first.itemId)!, {
      profile: baseProfile,
      slot: 'lunch',
      library: LIBRARY,
    })[0];
    if (cand) {
      const swapped = applyMealSwap(
        p,
        { localDate: day.localDate, slot: 'lunch', itemIndex: 0 },
        cand.planned,
        targets,
      );
      const newLunch = swapped.days[0]!.meals.find((m) => m.slot === 'lunch')!;
      expect(newLunch.items[0]!.itemId).toBe(cand.item.id);
      expect(swapped.days[0]!.totals.kcal).toBeCloseTo(
        day.totals.kcal - first.nutrients.kcal + cand.planned.nutrients.kcal,
        -1,
      );
      expect(swapped.days[1]).toBe(p.days[1]);
    }
    const rescaled = rescaleMealItem(
      p,
      { localDate: day.localDate, slot: 'lunch', itemIndex: 0 },
      { quantity: first.quantity * 2 },
      LIB_MAP,
      targets,
    );
    expect(rescaled.days[0]!.meals.find((m) => m.slot === 'lunch')!.items[0]!.grams).toBe(
      first.grams * 2,
    );
    expect(() =>
      rescaleMealItem(
        p,
        { localDate: day.localDate, slot: 'lunch', itemIndex: 0 },
        { quantity: 0 },
        LIB_MAP,
        targets,
      ),
    ).toThrow();
    expect(() =>
      rescaleMealItem(
        p,
        { localDate: '2030-01-01', slot: 'lunch', itemIndex: 0 },
        { quantity: 1 },
        LIB_MAP,
        targets,
      ),
    ).toThrow();
  });
});

describe('shopping list and day totals', () => {
  it('expands recipes into raw ingredients by portion', () => {
    const roti = LIB_MAP.get('r-roti')! as RecipeInfo;
    const list = buildShoppingList(
      {
        days: [
          {
            meals: [
              {
                items: [
                  { itemId: roti.id, servingKey: 'piece', quantity: 4 }, // 160 g of 450 g yield
                  { itemId: 'f-banana', servingKey: 'piece', quantity: 2 },
                  { itemId: 'gone', servingKey: 'piece', quantity: 1 },
                ],
              },
            ],
          },
        ],
      },
      LIB_MAP,
    );
    const atta = list.groups
      .find((g) => g.category === 'cereal')!
      .items.find((i) => i.slug === 'atta')!;
    expect(atta.grams).toBe(150); // 300 × 160/450 = 106.7 → 150 (50 g steps)
    expect(list.groups.find((g) => g.category === 'fruit')!.items[0]).toMatchObject({
      slug: 'banana',
      grams: 250,
    });
    expect(list.groups.find((g) => g.category === 'oil_fat')!.items[0]).toMatchObject({
      slug: 'oil',
      grams: 50,
    });
    expect(list.unknownItemIds).toEqual(['gone']);
    const weekly = buildShoppingList(plan(), LIB_MAP);
    expect(weekly.groups.length).toBeGreaterThan(3);
    const spices = weekly.groups.find((g) => g.category === 'spice_condiment');
    for (const i of spices?.items ?? []) expect(i.grams % 10).toBe(0);
  });

  it('totals a day with uncertainty and progress vs targets', () => {
    const banana = entryFor(LIB_MAP.get('f-banana')!, 120);
    expect(banana.nutrients.kcal).toBe(
      Math.round(forGrams(LIB_MAP.get('f-banana')!.per100g, 120).kcal),
    );
    const quick = { nutrients: { ...banana.nutrients, kcal: 300 }, uncertaintyPct: 25 };
    const t = dayTotals([banana, quick]);
    expect(t.totals.kcal).toBe(banana.nutrients.kcal + 300);
    // √((107·10)² + (300·25)²) / 407 ≈ 18.6 → 19
    expect(t.uncertaintyPct).toBe(19);
    expect(t.kcalRange.min).toBeLessThan(t.totals.kcal);
    expect(dayTotals([])).toMatchObject({ totals: { kcal: 0 }, uncertaintyPct: 0, entries: 0 });
    const prog = dayProgress(t.totals, targetsFor(2000));
    expect(prog.kcal).toEqual({
      consumed: t.totals.kcal,
      target: 2000,
      remaining: 2000 - t.totals.kcal,
      pct: Math.round((t.totals.kcal / 2000) * 100),
    });
    expect(dayProgress({ ...t.totals, kcal: 2500 }, targetsFor(2000)).kcal.remaining).toBe(0);
  });
});

describe('sweep: every diet × allergen × Jain × restriction × meals per day × calorie level', () => {
  /** Combinations the fixture library genuinely cannot serve (documented, asserted exact). */
  const KNOWN_GAPS = new Set<string>();

  it('produces valid, safe, full plans within ±15% kcal', () => {
    const failures: string[] = [];
    const gaps: string[] = [];
    let plans = 0;
    for (const dietType of DIET_TYPES) {
      for (const allergy of [undefined, ...ALLERGENS] as (Allergen | undefined)[]) {
        for (const jain of [false, true]) {
          for (const restriction of [undefined, ...DIET_RESTRICTIONS] as (
            DietRestriction | undefined
          )[]) {
            for (const mealsPerDay of [3, 4, 5, 6] as const) {
              for (const kcal of [1400, 2000, 2800]) {
                const profile: DietProfile = {
                  ...baseProfile,
                  dietType,
                  jain,
                  allergies: allergy ? [allergy] : [],
                  restrictions: restriction ? [restriction] : [],
                  mealsPerDay,
                  budget: 'medium',
                };
                const key = `${dietType}|${allergy ?? '-'}|${jain}|${restriction ?? '-'}|${mealsPerDay}|${kcal}`;
                const targets = targetsFor(kcal);
                const p = buildMealPlan({
                  profile,
                  targets,
                  library: LIBRARY,
                  weekStart: '2027-01-04',
                  seed: key,
                });
                plans++;
                if (p.notes.some((x) => x.code === 'slot_unfilled')) {
                  gaps.push(key);
                  continue;
                }
                const v = validateMealPlan(p, profile, targets, LIB_MAP);
                if (v.errors.length)
                  failures.push(`${key}: ${v.errors.map((e) => e.code).join(',')}`);
                for (const day of p.days) {
                  if (Math.abs(day.totals.kcal - kcal) > kcal * 0.15)
                    failures.push(`${key}: ${day.localDate} ${day.totals.kcal} kcal`);
                  for (const meal of day.meals)
                    if (!meal.items.length) failures.push(`${key}: empty ${meal.slot}`);
                }
                for (const it of allItems(p))
                  if (!isAllowed(LIB_MAP.get(it.itemId)!, profile))
                    failures.push(`${key}: unsafe ${it.itemId}`);
              }
            }
          }
        }
      }
    }
    expect(plans).toBe(4 * 11 * 2 * 9 * 4 * 3);
    expect(failures.slice(0, 20)).toEqual([]);
    expect(gaps.filter((g) => !KNOWN_GAPS.has(g))).toEqual([]);
  }, 120_000);

  it('property: random profiles never get an unsafe item', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          dietType: fc.constantFrom(...DIET_TYPES),
          jain: fc.boolean(),
          allergies: fc.uniqueArray(fc.constantFrom(...ALLERGENS), { maxLength: 4 }),
          restrictions: fc.uniqueArray(fc.constantFrom(...DIET_RESTRICTIONS), { maxLength: 3 }),
          mealsPerDay: fc.constantFrom(3 as const, 4 as const, 5 as const, 6 as const),
          budget: fc.constantFrom('low' as const, 'medium' as const, 'high' as const),
          pregnant: fc.boolean(),
          kcal: fc.integer({ min: 1200, max: 3500 }),
          seed: fc.string(),
        }),
        (r) => {
          const profile: DietProfile = {
            ...baseProfile,
            ...r,
            constraintTags: r.pregnant ? ['pregnancy_safe_only', 'no_fasting'] : [],
          };
          const p = buildMealPlan({
            profile,
            targets: targetsFor(r.kcal),
            library: LIBRARY,
            weekStart: '2027-03-01',
            seed: r.seed,
          });
          for (const it of allItems(p)) {
            const item = LIB_MAP.get(it.itemId)!;
            if (!isAllowed(item, profile)) return false;
            if (item.flags.includes('alcohol')) return false;
          }
          const v = validateMealPlan(p, profile, targetsFor(r.kcal), LIB_MAP);
          return v.errors.every((e) => e.code === 'slot_empty' || e.code === 'day_below_floor');
        },
      ),
      { numRuns: 400 },
    );
  });
});

// -------------------------------------------------------------------------------------------------
// Real content: the same library the API serves (content/foods.json + content/recipes.json, with
// recipe nutrition computed as on import). Mandatory: a content change that leaves some profile
// without a safe, valid plan fails CI.
// -------------------------------------------------------------------------------------------------

describe('real content', () => {
  function load(): LibraryItem[] {
    const check = checkNutritionContent(
      JSON.parse(readFileSync('content/foods.json', 'utf8')),
      JSON.parse(readFileSync('content/recipes.json', 'utf8')),
    );
    expect(check.problems).toEqual([]);
    const foods = check.foods.map(toFoodInfo);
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
    // Same order as the API's library cache.
    return [...foods, ...recipes].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  }
  const library = load();
  const map = new Map(library.map((i) => [i.id, i]));

  /**
   * Combinations the real library cannot serve with a full plan (documented in docs/nutrition.md).
   * Asserted exactly: a new gap fails, and so does a gap that has been fixed (remove it here).
   */
  const KNOWN_GAPS = new Set<string>([]);

  it('serves every diet × allergen × Jain × restriction × meals per day × calorie level', () => {
    expect(library.length).toBeGreaterThan(400);
    const failures: string[] = [];
    const gaps: string[] = [];
    const offTarget: string[] = [];
    let plans = 0;
    let days = 0;
    let saltyDays = 0;
    for (const dietType of DIET_TYPES) {
      for (const allergy of [undefined, ...ALLERGENS] as (Allergen | undefined)[]) {
        for (const jain of [false, true]) {
          for (const restriction of [undefined, ...DIET_RESTRICTIONS] as (
            DietRestriction | undefined
          )[]) {
            for (const mealsPerDay of [3, 4, 5, 6] as const) {
              for (const kcal of [1400, 2000, 2800]) {
                const profile: DietProfile = {
                  ...baseProfile,
                  dietType,
                  jain,
                  allergies: allergy ? [allergy] : [],
                  restrictions: restriction ? [restriction] : [],
                  mealsPerDay,
                  budget: 'medium',
                };
                const key = `${dietType}|${allergy ?? '-'}|${jain}|${restriction ?? '-'}|${mealsPerDay}|${kcal}`;
                const targets = targetsFor(kcal);
                const p = buildMealPlan({
                  profile,
                  targets,
                  library,
                  weekStart: '2027-01-04',
                  seed: key,
                  trainingWeekdays: [1, 3, 5],
                });
                plans++;
                for (const it of allItems(p))
                  if (!isAllowed(map.get(it.itemId)!, profile))
                    failures.push(`${key}: unsafe ${it.itemId}`);
                if (p.notes.some((x) => x.code === 'slot_unfilled')) {
                  gaps.push(key);
                  continue;
                }
                const v = validateMealPlan(p, profile, targets, map);
                if (v.errors.length)
                  failures.push(`${key}: ${v.errors.map((e) => e.code).join(',')}`);
                for (const day of p.days) {
                  if (Math.abs(day.totals.kcal - kcal) > kcal * 0.15)
                    offTarget.push(`${key}: ${day.localDate} ${day.totals.kcal} kcal`);
                  days++;
                  if (day.totals.sodiumMg > sodiumLimit(profile)) saltyDays++;
                }
              }
            }
          }
        }
      }
    }
    // Before salt caps and sodium-aware planning, 84% of days were over the limit; now ~7%.
    expect(saltyDays / days).toBeLessThan(0.1);
    expect(plans).toBe(
      DIET_TYPES.length * (ALLERGENS.length + 1) * 2 * (DIET_RESTRICTIONS.length + 1) * 4 * 3,
    );
    expect(failures.slice(0, 20)).toEqual([]);
    expect(gaps.filter((g) => !KNOWN_GAPS.has(g)).slice(0, 20)).toEqual([]);
    expect([...KNOWN_GAPS].filter((g) => !gaps.includes(g))).toEqual([]);
    expect(offTarget.slice(0, 20)).toEqual([]);
  }, 600_000);

  it('never serves an unsafe item to random multi-constraint profiles (pregnancy included)', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          dietType: fc.constantFrom(...DIET_TYPES),
          jain: fc.boolean(),
          allergies: fc.uniqueArray(fc.constantFrom(...ALLERGENS), { maxLength: 4 }),
          restrictions: fc.uniqueArray(fc.constantFrom(...DIET_RESTRICTIONS), { maxLength: 3 }),
          mealsPerDay: fc.constantFrom(3 as const, 4 as const, 5 as const, 6 as const),
          budget: fc.constantFrom('low' as const, 'medium' as const, 'high' as const),
          pregnant: fc.boolean(),
          kcal: fc.integer({ min: 1200, max: 3500 }),
          seed: fc.string(),
        }),
        (r) => {
          const profile: DietProfile = {
            ...baseProfile,
            ...r,
            constraintTags: r.pregnant ? ['pregnancy_safe_only', 'no_fasting'] : [],
          };
          const p = buildMealPlan({
            profile,
            targets: targetsFor(r.kcal),
            library,
            weekStart: '2027-03-01',
            seed: r.seed,
          });
          for (const it of allItems(p)) {
            const item = map.get(it.itemId)!;
            if (!isAllowed(item, profile)) return false;
            if (item.flags.includes('alcohol')) return false;
          }
          const v = validateMealPlan(p, profile, targetsFor(r.kcal), map);
          return v.errors.every((e) => e.code === 'slot_empty' || e.code === 'day_below_floor');
        },
      ),
      { numRuns: 300 },
    );
  });
});
