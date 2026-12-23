import { Types } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import { defaultServing, itemIssues } from '../../engine/nutrition/eligibility.js';
import { forGrams, roundNutrients, type Nutrients } from '../../engine/nutrition/nutrients.js';
import { fitsSlot } from '../../engine/nutrition/planner.js';
import type {
  DietProfile,
  FoodInfo,
  LibraryItem,
  RecipeInfo,
  Serving,
} from '../../engine/nutrition/types.js';
import type { FoodCategory, MealSlot } from '../../engine/nutrition/vocab.js';
import type { FoodDoc, FoodModel, RecipeDoc, RecipeModel } from './food.model.js';
import { safetyReasonView, type SafetyReasonView } from './nutrition.messages.js';

/** How long the in-memory copy of the published library is reused. */
const CACHE_MS = 60_000;

/** What a user may see. Calorie numbers are hidden for people whose screening asks for it. */
export interface Display {
  showCalorieNumbers: boolean;
  showWaterTarget: boolean;
}
export const FULL_DISPLAY: Display = { showCalorieNumbers: true, showWaterTarget: true };

/** Nutrients for display: `kcal` is null when calorie numbers are hidden. */
export type NutrientsView = Omit<Nutrients, 'kcal'> & { kcal: number | null };

export const nutrientsView = (n: Nutrients, display: Display): NutrientsView => ({
  ...roundNutrients(n),
  kcal: display.showCalorieNumbers ? Math.round(n.kcal) : null,
});

export interface ServingView {
  key: string;
  label: string;
  grams: number;
  default: boolean;
}

export interface ItemSummaryView {
  id: string;
  kind: 'food' | 'recipe';
  slug: string;
  name: string;
  category: FoodCategory | null;
  role: RecipeInfo['role'] | null;
  dietType: LibraryItem['dietType'];
  jainFriendly: boolean;
  allergens: LibraryItem['allergens'];
  serving: ServingView;
  /** Nutrients of the default serving. */
  perServing: NutrientsView;
  /** ± percent on energy. */
  uncertaintyPct: number;
  /** A for analysed foods; recipes are computed from ingredients. */
  quality: { source: string; grade: 'A' | 'B' | 'C' | null };
  costTier: 1 | 2 | 3;
}

export interface ItemSearch {
  q?: string | undefined;
  kind?: 'food' | 'recipe' | undefined;
  slot?: MealSlot | undefined;
  category?: FoodCategory | undefined;
  /** Only items that are safe for the user's diet and health answers. */
  suitableOnly?: boolean | undefined;
  limit: number;
  cursor?: string | undefined;
}

const normalise = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();

const servingView = (s: Serving, locale: Locale): ServingView => ({
  key: s.key,
  label: localize(s.label, locale),
  grams: s.grams,
  default: Boolean(s.default),
});

const toFood = (d: FoodDoc): FoodInfo => ({
  kind: 'food',
  id: d._id.toHexString(),
  slug: d.slug,
  name: d.name,
  aliases: d.aliases,
  category: d.category,
  dietType: d.dietType,
  jainFriendly: d.jainFriendly,
  allergens: d.allergens,
  flags: d.flags,
  per100g: d.per100g,
  servings: d.servings,
  uncertaintyPct: d.uncertaintyPct,
  costTier: d.costTier,
  quality: {
    source: d.quality.source,
    grade: d.quality.grade,
    ...(d.quality.reference ? { reference: d.quality.reference } : {}),
  },
});

const toRecipe = (d: RecipeDoc): RecipeInfo => ({
  kind: 'recipe',
  id: d._id.toHexString(),
  slug: d.slug,
  name: d.name,
  aliases: d.aliases,
  dietType: d.dietType,
  jainFriendly: d.jainFriendly,
  allergens: d.allergens,
  flags: d.flags,
  per100g: d.per100g,
  servings: d.servings,
  uncertaintyPct: d.uncertaintyPct,
  costTier: d.costTier,
  cuisines: d.cuisines,
  mealSlots: d.mealSlots,
  tags: d.tags,
  ingredients: d.ingredients.map((i) => ({
    foodId: i.foodId.toHexString(),
    grams: i.grams,
    ...(i.optional ? { optional: true } : {}),
  })),
  cookedYieldGrams: d.cookedYieldGrams,
  yieldServings: d.yieldServings,
  prepMinutes: d.prepMinutes,
  role: d.role,
});

interface Cache {
  at: number;
  items: LibraryItem[];
  byId: Map<string, LibraryItem>;
  bySlug: Map<string, LibraryItem>;
  recipeDocs: Map<string, RecipeDoc>;
  /** Normalised search text per item id. */
  text: Map<string, { names: string[]; all: string }>;
}

/** The published food and recipe library, cached in memory (small, read on every plan and log). */
export class NutritionLibrary {
  private cache: Cache | null = null;

  constructor(
    private readonly models: { foods: FoodModel; recipes: RecipeModel },
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  private async load(): Promise<Cache> {
    if (this.cache && this.now() - this.cache.at < CACHE_MS) return this.cache;
    const live = { status: 'published' as const, deletedAt: { $exists: false } };
    const [foods, recipes] = await Promise.all([
      this.models.foods.find(live).sort({ slug: 1 }).lean<FoodDoc[]>(),
      this.models.recipes.find(live).sort({ slug: 1 }).lean<RecipeDoc[]>(),
    ]);
    const items: LibraryItem[] = [...foods.map(toFood), ...recipes.map(toRecipe)].sort((a, b) =>
      a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0,
    );
    const text = new Map(
      items.map((i) => {
        const names = [i.name.en, i.name.hi ?? '', ...i.aliases, i.slug.replace(/-/g, ' ')].map(
          normalise,
        );
        return [i.id, { names, all: names.join(' | ') }] as const;
      }),
    );
    this.cache = {
      at: this.now(),
      items,
      byId: new Map(items.map((i) => [i.id, i])),
      bySlug: new Map(items.map((i) => [i.slug, i])),
      recipeDocs: new Map(recipes.map((r) => [r._id.toHexString(), r])),
      text,
    };
    return this.cache;
  }

  async items(): Promise<LibraryItem[]> {
    return (await this.load()).items;
  }

  async map(): Promise<Map<string, LibraryItem>> {
    return (await this.load()).byId;
  }

  async byId(id: string): Promise<LibraryItem | undefined> {
    return (await this.load()).byId.get(id);
  }

  async ready(): Promise<boolean> {
    const { items } = await this.load();
    return items.some((i) => i.kind === 'recipe') && items.some((i) => i.kind === 'food');
  }

  async assertReady(): Promise<void> {
    if (!(await this.ready())) {
      throw new AppError(503, ErrorCode.NUTRITION_LIBRARY_UNAVAILABLE, {
        detail: 'The food library has not been imported yet.',
      });
    }
  }

  /** By id or slug; 404 if missing or unpublished. */
  async require(idOrSlug: string, kind?: 'food' | 'recipe'): Promise<LibraryItem> {
    const { byId, bySlug } = await this.load();
    const item =
      Types.ObjectId.isValid(idOrSlug) && idOrSlug.length === 24
        ? byId.get(idOrSlug)
        : bySlug.get(idOrSlug);
    if (!item || (kind && item.kind !== kind))
      throw errors.notFound(kind === 'recipe' ? 'Recipe not found.' : 'Food not found.');
    return item;
  }

  /** Display name of a slug (for issue messages). */
  async nameResolver(locale: Locale): Promise<(slug: string) => string | undefined> {
    const { bySlug } = await this.load();
    return (slug) => {
      const item = bySlug.get(slug);
      return item ? localize(item.name, locale) : undefined;
    };
  }

  summary(item: LibraryItem, locale: Locale, display: Display = FULL_DISPLAY): ItemSummaryView {
    const serving = defaultServing(item);
    return {
      id: item.id,
      kind: item.kind,
      slug: item.slug,
      name: localize(item.name, locale),
      category: item.kind === 'food' ? item.category : null,
      role: item.kind === 'recipe' ? item.role : null,
      dietType: item.dietType,
      jainFriendly: item.jainFriendly,
      allergens: item.allergens,
      serving: servingView(serving, locale),
      perServing: nutrientsView(forGrams(item.per100g, serving.grams), display),
      uncertaintyPct: item.uncertaintyPct,
      quality:
        item.kind === 'food'
          ? { source: item.quality.source, grade: item.quality.grade }
          : { source: 'computed', grade: null },
      costTier: item.costTier,
    };
  }

  /** Full detail: servings, nutrition per serving and per 100 g, provenance, and for recipes the method. */
  async detail(item: LibraryItem, locale: Locale, display: Display = FULL_DISPLAY) {
    const { byId, recipeDocs } = await this.load();
    const base = {
      ...this.summary(item, locale, display),
      aliases: [...item.aliases],
      flags: [...item.flags],
      servings: [
        ...item.servings,
        ...(item.servings.some((s) => s.key === '100g')
          ? []
          : [{ key: '100g', label: { en: '100 g', hi: '100 ग्राम' }, grams: 100 }]),
      ].map((s) => ({
        ...servingView(s, locale),
        nutrients: nutrientsView(forGrams(item.per100g, s.grams), display),
      })),
      per100g: nutrientsView(item.per100g, display),
    };
    if (item.kind === 'food') {
      return {
        ...base,
        reference: item.quality.reference ?? null,
        recipe: null,
      };
    }
    const doc = recipeDocs.get(item.id);
    return {
      ...base,
      reference: null,
      recipe: {
        cuisines: [...item.cuisines],
        mealSlots: [...item.mealSlots],
        tags: [...item.tags],
        prepMinutes: item.prepMinutes,
        yieldServings: item.yieldServings,
        cookedYieldGrams: item.cookedYieldGrams,
        ingredients: item.ingredients.map((ing) => {
          const food = byId.get(ing.foodId);
          return {
            foodId: ing.foodId,
            slug: food?.slug ?? null,
            name: food ? localize(food.name, locale) : null,
            grams: ing.grams,
            optional: Boolean(ing.optional),
          };
        }),
        steps: (doc?.steps ?? []).map((s) => localize(s, locale)),
      },
    };
  }

  /** Why the item doesn't suit the profile (empty when it does). */
  reasons(item: LibraryItem, profile: DietProfile, locale: Locale): SafetyReasonView[] {
    return itemIssues(item, profile).safety.map((s) => safetyReasonView(s, locale));
  }

  /**
   * Foods and recipes together. With a query, items are ranked: exact name/alias match, then the
   * query as a leading word, as a whole word anywhere, as a prefix, as word prefixes, then
   * substring; ties by shorter name, then slug. Cursor = offset.
   */
  async search(
    query: ItemSearch,
    profile: DietProfile | null,
    locale: Locale,
    display: Display = FULL_DISPLAY,
  ) {
    const { items, text } = await this.load();
    const q = query.q ? normalise(query.q) : '';
    const scored: { item: LibraryItem; score: number }[] = [];
    for (const item of items) {
      if (query.kind && item.kind !== query.kind) continue;
      if (query.category && (item.kind !== 'food' || item.category !== query.category)) continue;
      if (query.slot && !fitsSlot(item, query.slot)) continue;
      if (query.suitableOnly && profile && itemIssues(item, profile).safety.length) continue;
      let score = 0;
      if (q) {
        const t = text.get(item.id);
        if (!t) continue;
        const words = (n: string) => n.split(' ');
        const qWords = q.split(' ');
        const hasPhrase = (n: string) => ` ${n} `.includes(` ${q} `);
        if (t.names.includes(q)) score = 6;
        // "dal" → "dal makhani" before "moong dal" before "dalia" (a different word that starts the same).
        else if (t.names.some((n) => n.startsWith(`${q} `))) score = 5;
        else if (t.names.some(hasPhrase)) score = 4;
        else if (t.names.some((n) => n.startsWith(q))) score = 3;
        else if (t.names.some((n) => qWords.every((qw) => words(n).some((w) => w.startsWith(qw)))))
          score = 2;
        else if (t.all.includes(q)) score = 1;
        else continue;
      }
      scored.push({ item, score });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        (q ? a.item.name.en.length - b.item.name.en.length : 0) ||
        (a.item.slug < b.item.slug ? -1 : 1),
    );
    const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
    const page = scored.slice(offset, offset + query.limit);
    return {
      items: page.map(({ item }) => ({
        ...this.summary(item, locale, display),
        ...(profile
          ? (() => {
              const reasons = this.reasons(item, profile, locale);
              return { safeForUser: reasons.length === 0, reasons };
            })()
          : {}),
      })),
      total: scored.length,
      nextCursor: offset + query.limit < scored.length ? String(offset + query.limit) : null,
    };
  }
}
