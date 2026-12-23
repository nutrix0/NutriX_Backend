/**
 * One adapter per content type: converts live documents to content-file format, validates a draft
 * with the same checks the import scripts use, and writes a published revision live. Content-file
 * format is the single exchange format (what `content/*.json` holds and `content:export` writes).
 */
import type { ClientSession, Types } from 'mongoose';
import type { z } from 'zod';
import {
  checkNutritionContent,
  FoodContentSchema,
  RecipeContentSchema,
} from '../nutrition/content.js';
import type { FoodDoc, FoodModel, RecipeDoc, RecipeModel } from '../nutrition/food.model.js';
import { foodFields, recipeFields } from '../nutrition/nutrition-import.js';
import { AchievementContent, hashOf } from '../progress/achievement-import.js';
import type { AchievementDoc } from '../progress/progress.models.js';
import { ExerciseContentSchema, exerciseFields } from '../workouts/exercise-import.js';
import type { ExerciseDoc, ExerciseModel } from '../workouts/exercise.model.js';
import type { CmsMeta } from './cms-meta.js';
import type { ContentType } from './revision.model.js';
import type { Model } from 'mongoose';

export type LiveStatus = 'published' | 'retired';
type Data = Record<string, unknown>;

export interface LiveItem {
  key: string;
  name: string;
  status: LiveStatus;
  data: Data;
  cms?: CmsMeta;
  updatedAt?: Date;
}

export interface LiveSummary {
  key: string;
  name: string;
  status: LiveStatus;
  source: 'import' | 'cms';
  revision: number | null;
  updatedAt: Date | null;
}

export interface Validation {
  /** Parsed item (schema defaults applied); undefined when the schema rejects it. */
  normalized?: Data;
  errors: string[];
  warnings: string[];
  safetyChanges: string[];
  /** Values the server computes (recipes: nutrition and diet/allergen flags). */
  derived?: Data;
}

export interface ListQuery {
  status?: LiveStatus | undefined;
  q?: string | undefined;
  skip: number;
  limit: number;
}

export interface ContentAdapter {
  readonly type: ContentType;
  keyOf(data: unknown): string | undefined;
  live(key: string): Promise<LiveItem | null>;
  list(query: ListQuery): Promise<{ items: LiveSummary[]; total: number }>;
  counts(): Promise<{ published: number; retired: number }>;
  validate(data: unknown, key: string): Promise<Validation>;
  /** Writes a validated item live (upsert), inside the publish transaction. */
  publish(data: Data, meta: CmsMeta, session: ClientSession): Promise<{ extraPaths: string[] }>;
  retire(key: string, meta: CmsMeta): Promise<void>;
  restore(key: string, meta: CmsMeta): Promise<void>;
  /** Website paths that show the item (for on-demand revalidation). */
  webPaths(key: string): string[];
}

// ----- helpers -----------------------------------------------------------------------------

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const textQuery = (q: string | undefined, fields: string[]) => {
  if (!q?.trim()) return {};
  const re = new RegExp(escapeRegex(q.trim()), 'i');
  return { $or: fields.map((f) => ({ [f]: re })) };
};
const zodErrors = (error: z.ZodError) =>
  error.issues
    .slice(0, 50)
    .map((i) => `${i.path.length ? i.path.join('.') : '(item)'}: ${i.message}`);
const sameSet = (a: readonly unknown[] = [], b: readonly unknown[] = []) =>
  a.length === b.length && a.every((x) => b.includes(x));
/** Drops Mongo/Mongoose fields from a lean sub-document. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const text = (t: { en: string; hi?: string | undefined }) =>
  t.hi === undefined ? { en: t.en } : { en: t.en, hi: t.hi };
const servingsOf = (s: FoodDoc['servings']) =>
  s.map((x) => ({
    key: x.key,
    label: text(x.label),
    grams: x.grams,
    ...(x.default ? { default: true } : {}),
  }));
const keyCheck = (data: unknown, keyField: string, key: string): string[] => {
  const k = (data as Record<string, unknown> | null)?.[keyField];
  return typeof k === 'string' && k !== key ? [`${keyField}: cannot change (${key})`] : [];
};
const pageOf = <T>(
  query: ListQuery,
  cursor: { skip: (n: number) => { limit: (n: number) => T } },
) => cursor.skip(query.skip).limit(query.limit);

// ----- exercises ---------------------------------------------------------------------------

export class ExerciseAdapter implements ContentAdapter {
  readonly type = 'exercises' as const;
  constructor(private readonly model: ExerciseModel) {}

  keyOf(data: unknown) {
    const slug = (data as { slug?: unknown } | null)?.slug;
    return typeof slug === 'string' ? slug : undefined;
  }

  private async slugsById(ids: Types.ObjectId[]) {
    if (!ids.length) return new Map<string, string>();
    const docs = await this.model.find({ _id: { $in: ids } }, { slug: 1 }).lean();
    return new Map(docs.map((d) => [d._id.toHexString(), d.slug]));
  }

  private async toContent(doc: ExerciseDoc): Promise<Data> {
    const slugs = await this.slugsById([
      ...doc.regressionIds,
      ...doc.progressionIds,
      ...doc.alternativeIds,
    ]);
    const rel = (ids: Types.ObjectId[]) =>
      ids.map((id) => slugs.get(id.toHexString())).filter((s): s is string => s !== undefined);
    const m = doc.media;
    const hasMedia = m.thumbnailUrl || m.videoUrl || m.imageUrls.length || m.license !== 'none';
    const data: Data = {
      slug: doc.slug,
      name: text(doc.name),
      aliases: doc.aliases,
      primaryMuscles: doc.primaryMuscles,
      secondaryMuscles: doc.secondaryMuscles,
      movementPattern: doc.movementPattern,
      equipment: doc.equipment,
      location: doc.location,
      difficulty: doc.difficulty,
      impact: doc.impact,
      mechanics: doc.mechanics,
      unilateral: doc.unilateral,
      trackingType: doc.trackingType,
      contraindicationTags: doc.contraindicationTags,
      instructions: doc.instructions.map(text),
      cues: doc.cues.map(text),
      commonMistakes: doc.commonMistakes.map(text),
      regressions: rel(doc.regressionIds),
      progressions: rel(doc.progressionIds),
      alternatives: rel(doc.alternativeIds),
      ...(hasMedia
        ? {
            media: {
              ...(m.thumbnailUrl ? { thumbnailUrl: m.thumbnailUrl } : {}),
              imageUrls: m.imageUrls,
              ...(m.videoUrl ? { videoUrl: m.videoUrl } : {}),
              license: m.license,
              ...(m.attribution ? { attribution: m.attribution } : {}),
            },
          }
        : {}),
    };
    const parsed = ExerciseContentSchema.safeParse(plain(data));
    return parsed.success ? parsed.data : plain(data);
  }

  private summary(d: ExerciseDoc): LiveSummary {
    return {
      key: d.slug,
      name: d.name.en,
      status: d.deletedAt ? 'retired' : 'published',
      source: d.cms?.source ?? 'import',
      revision: d.cms?.revision ?? null,
      updatedAt: d.updatedAt,
    };
  }

  async live(key: string): Promise<LiveItem | null> {
    const doc = await this.model.findOne({ slug: key }).lean<ExerciseDoc>();
    if (!doc) return null;
    return {
      key,
      name: doc.name.en,
      status: doc.deletedAt ? 'retired' : 'published',
      data: await this.toContent(doc),
      ...(doc.cms ? { cms: doc.cms } : {}),
      updatedAt: doc.updatedAt,
    };
  }

  private filter(query: Pick<ListQuery, 'status' | 'q'>) {
    return {
      ...(query.status === 'retired'
        ? { deletedAt: { $exists: true } }
        : query.status === 'published'
          ? { deletedAt: { $exists: false } }
          : {}),
      ...textQuery(query.q, ['slug', 'name.en', 'name.hi', 'aliases']),
    };
  }

  async list(query: ListQuery) {
    const filter = this.filter(query);
    const [docs, total] = await Promise.all([
      pageOf(query, this.model.find(filter).sort({ slug: 1 })).lean<ExerciseDoc[]>(),
      this.model.countDocuments(filter),
    ]);
    return { items: docs.map((d) => this.summary(d)), total };
  }

  async counts() {
    const [published, retired] = await Promise.all([
      this.model.countDocuments({ deletedAt: { $exists: false } }),
      this.model.countDocuments({ deletedAt: { $exists: true } }),
    ]);
    return { published, retired };
  }

  async validate(data: unknown, key: string): Promise<Validation> {
    const errors = keyCheck(data, 'slug', key);
    const parsed = ExerciseContentSchema.safeParse(data);
    if (!parsed.success)
      return { errors: [...errors, ...zodErrors(parsed.error)], warnings: [], safetyChanges: [] };
    const e = parsed.data;
    const related = [...new Set([...e.regressions, ...e.progressions, ...e.alternatives])];
    if (related.includes(e.slug)) errors.push('an exercise cannot refer to itself');
    const found = related.length
      ? await this.model
          .find({ slug: { $in: related }, deletedAt: { $exists: false } }, { slug: 1 })
          .lean()
      : [];
    const known = new Set(found.map((d) => d.slug));
    for (const s of related)
      if (!known.has(s) && s !== e.slug) errors.push(`unknown or retired exercise ${s}`);

    const warnings: string[] = [];
    if (!e.name.hi) warnings.push('name has no Hindi');
    if (e.instructions.some((t) => !t.hi)) warnings.push('some instructions have no Hindi');
    if (!e.media) warnings.push('no licensed media yet');

    const live = await this.model
      .findOne({ slug: key }, { contraindicationTags: 1, impact: 1 })
      .lean<ExerciseDoc>();
    const safetyChanges: string[] = [];
    if (!live) safetyChanges.push('new exercise');
    else {
      if (!sameSet(live.contraindicationTags, e.contraindicationTags))
        safetyChanges.push('contraindicationTags');
      if (live.impact !== e.impact) safetyChanges.push('impact');
    }
    return { normalized: e, errors, warnings, safetyChanges };
  }

  async publish(data: Data, meta: CmsMeta, session: ClientSession) {
    const e = ExerciseContentSchema.parse(data);
    await this.model.updateOne(
      { slug: e.slug },
      {
        $set: { ...exerciseFields(e), status: 'published', cms: meta, reviewedBy: meta.updatedBy },
        $unset: { deletedAt: 1 },
        $setOnInsert: {
          schemaVersion: 1,
          regressionIds: [],
          progressionIds: [],
          alternativeIds: [],
        },
      },
      { upsert: true, session },
    );
    const slugs = [...new Set([...e.regressions, ...e.progressions, ...e.alternatives])];
    const docs = slugs.length
      ? await this.model
          .find({ slug: { $in: slugs } }, { slug: 1 })
          .session(session)
          .lean()
      : [];
    const idOf = new Map(docs.map((d) => [d.slug, d._id]));
    const ids = (list: string[]) =>
      list.map((s) => idOf.get(s)).filter((id): id is Types.ObjectId => id !== undefined);
    await this.model.updateOne(
      { slug: e.slug },
      {
        $set: {
          regressionIds: ids(e.regressions),
          progressionIds: ids(e.progressions),
          alternativeIds: ids(e.alternatives),
        },
      },
      { session },
    );
    return { extraPaths: [] };
  }

  async retire(key: string, meta: CmsMeta) {
    await this.model.updateOne(
      { slug: key },
      { $set: { deletedAt: new Date(), status: 'draft', cms: meta } },
    );
  }

  async restore(key: string, meta: CmsMeta) {
    await this.model.updateOne(
      { slug: key },
      { $set: { status: 'published', cms: meta }, $unset: { deletedAt: 1 } },
    );
  }

  webPaths(key: string) {
    return [
      `/exercises/${key}`,
      `/hi/exercises/${key}`,
      '/exercises',
      '/hi/exercises',
      '/sitemap.xml',
    ];
  }
}

// ----- foods and recipes -------------------------------------------------------------------

interface NutritionLive {
  foods: FoodDoc[];
  recipes: RecipeDoc[];
  slugByFoodId: Map<string, string>;
}

function foodContent(doc: FoodDoc): Data {
  const data = {
    slug: doc.slug,
    name: text(doc.name),
    aliases: doc.aliases,
    category: doc.category,
    dietType: doc.dietType,
    jainFriendly: doc.jainFriendly,
    allergens: doc.allergens,
    flags: doc.flags,
    costTier: doc.costTier,
    servings: servingsOf(doc.servings),
    per100g: doc.per100g,
    quality: {
      source: doc.quality.source,
      grade: doc.quality.grade,
      reference: doc.quality.reference ?? '',
      ...(doc.quality.note ? { note: doc.quality.note } : {}),
    },
    uncertaintyPct: doc.uncertaintyPct,
  };
  const parsed = FoodContentSchema.safeParse(plain(data));
  return parsed.success ? parsed.data : plain(data);
}

function recipeContent(doc: RecipeDoc, slugByFoodId: ReadonlyMap<string, string>): Data {
  const data = {
    slug: doc.slug,
    name: text(doc.name),
    aliases: doc.aliases,
    cuisines: doc.cuisines,
    mealSlots: doc.mealSlots,
    tags: doc.tags,
    role: doc.role,
    ingredients: doc.ingredients.map((i) => ({
      food: slugByFoodId.get(i.foodId.toHexString()) ?? i.foodId.toHexString(),
      grams: i.grams,
      ...(i.optional ? { optional: true } : {}),
    })),
    cookedYieldGrams: doc.cookedYieldGrams,
    yieldServings: doc.yieldServings,
    servings: servingsOf(doc.servings),
    prepMinutes: doc.prepMinutes,
    steps: doc.steps.map(text),
    costTier: doc.costTier,
  };
  const parsed = RecipeContentSchema.safeParse(plain(data));
  return parsed.success ? parsed.data : plain(data);
}

type SafetyField = 'dietType' | 'jainFriendly' | 'allergens' | 'flags';
function safetyDiff(
  prefix: string,
  before: Pick<FoodDoc, SafetyField>,
  after: Pick<FoodDoc, SafetyField>,
): string[] {
  const out: string[] = [];
  if (before.dietType !== after.dietType) out.push(`${prefix}dietType`);
  if (before.jainFriendly !== after.jainFriendly) out.push(`${prefix}jainFriendly`);
  if (!sameSet(before.allergens, after.allergens)) out.push(`${prefix}allergens`);
  if (!sameSet(before.flags, after.flags)) out.push(`${prefix}flags`);
  return out;
}

/** Shared loading and whole-library checks for foods and recipes. */
class NutritionContent {
  constructor(
    readonly foods: FoodModel,
    readonly recipes: RecipeModel,
  ) {}

  async load(session?: ClientSession): Promise<NutritionLive> {
    const [foods, recipes] = await Promise.all([
      this.foods
        .find({})
        .session(session ?? null)
        .lean<FoodDoc[]>(),
      this.recipes
        .find({ deletedAt: { $exists: false } })
        .session(session ?? null)
        .lean<RecipeDoc[]>(),
    ]);
    return {
      foods,
      recipes,
      slugByFoodId: new Map(foods.map((f) => [f._id.toHexString(), f.slug])),
    };
  }

  /** Content arrays of the live (not retired) library. */
  contentOf(live: NutritionLive) {
    return {
      foods: live.foods.filter((f) => !f.deletedAt).map(foodContent),
      recipes: live.recipes.map((r) => recipeContent(r, live.slugByFoodId)),
    };
  }

  /** Problems the candidate library has that the current library doesn't. */
  newProblems(
    current: { foods: Data[]; recipes: Data[] },
    candidate: { foods: unknown[]; recipes: unknown[] },
  ) {
    const before = new Set(checkNutritionContent(current.foods, current.recipes).problems);
    const check = checkNutritionContent(candidate.foods, candidate.recipes);
    return { problems: check.problems.filter((p) => !before.has(p)), check };
  }
}

const replaceBySlug = (items: Data[], item: unknown, slug: string) => {
  const out = items.filter((x) => x.slug !== slug);
  out.push(item as Data);
  return out;
};

export class FoodAdapter implements ContentAdapter {
  readonly type = 'foods' as const;
  constructor(private readonly content: NutritionContent) {}

  keyOf(data: unknown) {
    const slug = (data as { slug?: unknown } | null)?.slug;
    return typeof slug === 'string' ? slug : undefined;
  }

  async live(key: string): Promise<LiveItem | null> {
    const doc = await this.content.foods.findOne({ slug: key }).lean<FoodDoc>();
    if (!doc) return null;
    return {
      key,
      name: doc.name.en,
      status: doc.deletedAt ? 'retired' : 'published',
      data: foodContent(doc),
      ...(doc.cms ? { cms: doc.cms } : {}),
      updatedAt: doc.updatedAt,
    };
  }

  async list(query: ListQuery) {
    const filter = {
      ...(query.status === 'retired'
        ? { deletedAt: { $exists: true } }
        : query.status === 'published'
          ? { deletedAt: { $exists: false } }
          : {}),
      ...textQuery(query.q, ['slug', 'name.en', 'name.hi', 'aliases']),
    };
    const [docs, total] = await Promise.all([
      pageOf(query, this.content.foods.find(filter).sort({ slug: 1 })).lean<FoodDoc[]>(),
      this.content.foods.countDocuments(filter),
    ]);
    return { items: docs.map((d) => summaryOf(d)), total };
  }

  async counts() {
    return countsOf(this.content.foods);
  }

  private dependents(live: NutritionLive, slug: string) {
    const food = live.foods.find((f) => f.slug === slug);
    if (!food) return [];
    const id = food._id.toHexString();
    return live.recipes.filter((r) => r.ingredients.some((i) => i.foodId.toHexString() === id));
  }

  async validate(data: unknown, key: string): Promise<Validation> {
    const errors = keyCheck(data, 'slug', key);
    const parsed = FoodContentSchema.safeParse(data);
    if (!parsed.success)
      return { errors: [...errors, ...zodErrors(parsed.error)], warnings: [], safetyChanges: [] };
    const f = parsed.data;
    const live = await this.content.load();
    const current = this.content.contentOf(live);
    const { problems, check } = this.content.newProblems(current, {
      foods: replaceBySlug(current.foods, f, f.slug),
      recipes: current.recipes,
    });
    errors.push(...problems);

    const warnings: string[] = [];
    const deps = this.dependents(live, f.slug);
    if (deps.length)
      warnings.push(
        `${deps.length} recipe(s) use this food and will be recomputed: ${deps.map((r) => r.slug).join(', ')}`,
      );
    const existing = live.foods.find((x) => x.slug === f.slug);
    if (existing?.deletedAt) warnings.push('this food is retired; publishing restores it');
    const safetyChanges: string[] = [];
    if (!existing) safetyChanges.push('new food');
    else {
      safetyChanges.push(...safetyDiff('', existing, f));
      if (existing.category !== f.category) safetyChanges.push('category');
      for (const r of deps) {
        const after = check.recipes.find((c) => c.recipe.slug === r.slug)?.computed;
        if (after) safetyChanges.push(...safetyDiff(`recipe ${r.slug}: `, r, after));
      }
    }
    return { normalized: f, errors, warnings, safetyChanges };
  }

  async publish(data: Data, meta: CmsMeta, session: ClientSession) {
    const f = FoodContentSchema.parse(data);
    const now = new Date();
    await this.content.foods.updateOne(
      { slug: f.slug },
      {
        $set: {
          ...foodFields(f),
          status: 'published',
          cms: meta,
          reviewedBy: meta.updatedBy,
          updatedAt: now,
        },
        $unset: { deletedAt: 1 },
        $setOnInsert: { schemaVersion: 1, createdAt: now },
      },
      { upsert: true, session, timestamps: false },
    );
    // Recipes made with this food get their nutrition and diet/allergen flags recomputed.
    const live = await this.content.load(session);
    const deps = this.dependents(live, f.slug);
    if (!deps.length) return { extraPaths: [] };
    const current = this.content.contentOf(live);
    const check = checkNutritionContent(current.foods, current.recipes);
    for (const r of deps) {
      const c = check.recipes.find((x) => x.recipe.slug === r.slug)?.computed;
      if (!c) continue;
      await this.content.recipes.updateOne(
        { _id: r._id },
        {
          $set: {
            per100g: c.per100g,
            dietType: c.dietType,
            jainFriendly: c.jainFriendly,
            allergens: c.allergens,
            flags: c.flags,
            uncertaintyPct: c.uncertaintyPct,
            updatedAt: now,
          },
        },
        { session, timestamps: false },
      );
    }
    return { extraPaths: deps.flatMap((r) => [`/recipes/${r.slug}`, `/hi/recipes/${r.slug}`]) };
  }

  async retire(key: string, meta: CmsMeta) {
    const live = await this.content.load();
    const deps = this.dependents(live, key);
    if (deps.length)
      throw new RetireBlockedError(
        `Recipes still use this food: ${deps.map((r) => r.slug).join(', ')}. Change or retire them first.`,
      );
    await this.content.foods.updateOne(
      { slug: key },
      { $set: { deletedAt: new Date(), status: 'draft', cms: meta } },
    );
  }

  async restore(key: string, meta: CmsMeta) {
    await this.content.foods.updateOne(
      { slug: key },
      { $set: { status: 'published', cms: meta }, $unset: { deletedAt: 1 } },
    );
  }

  webPaths(key: string) {
    return [`/foods/${key}`, `/hi/foods/${key}`, '/foods', '/hi/foods', '/sitemap.xml'];
  }
}

export class RecipeAdapter implements ContentAdapter {
  readonly type = 'recipes' as const;
  constructor(private readonly content: NutritionContent) {}

  keyOf(data: unknown) {
    const slug = (data as { slug?: unknown } | null)?.slug;
    return typeof slug === 'string' ? slug : undefined;
  }

  async live(key: string): Promise<LiveItem | null> {
    const doc = await this.content.recipes.findOne({ slug: key }).lean<RecipeDoc>();
    if (!doc) return null;
    const foods = await this.content.foods
      .find({ _id: { $in: doc.ingredients.map((i) => i.foodId) } }, { slug: 1 })
      .lean<FoodDoc[]>();
    return {
      key,
      name: doc.name.en,
      status: doc.deletedAt ? 'retired' : 'published',
      data: recipeContent(doc, new Map(foods.map((f) => [f._id.toHexString(), f.slug]))),
      ...(doc.cms ? { cms: doc.cms } : {}),
      updatedAt: doc.updatedAt,
    };
  }

  async list(query: ListQuery) {
    const filter = {
      ...(query.status === 'retired'
        ? { deletedAt: { $exists: true } }
        : query.status === 'published'
          ? { deletedAt: { $exists: false } }
          : {}),
      ...textQuery(query.q, ['slug', 'name.en', 'name.hi', 'aliases']),
    };
    const [docs, total] = await Promise.all([
      pageOf(query, this.content.recipes.find(filter).sort({ slug: 1 })).lean<RecipeDoc[]>(),
      this.content.recipes.countDocuments(filter),
    ]);
    return { items: docs.map((d) => summaryOf(d)), total };
  }

  async counts() {
    return countsOf(this.content.recipes);
  }

  async validate(data: unknown, key: string): Promise<Validation> {
    const errors = keyCheck(data, 'slug', key);
    const parsed = RecipeContentSchema.safeParse(data);
    if (!parsed.success)
      return { errors: [...errors, ...zodErrors(parsed.error)], warnings: [], safetyChanges: [] };
    const r = parsed.data;
    const live = await this.content.load();
    const current = this.content.contentOf(live);
    const { problems, check } = this.content.newProblems(current, {
      foods: current.foods,
      recipes: replaceBySlug(current.recipes, r, r.slug),
    });
    errors.push(...problems);
    const checked = check.recipes.find((c) => c.recipe.slug === r.slug);
    const warnings: string[] = [];
    if (r.costTier === undefined && checked)
      warnings.push(`cost tier will be computed from ingredients (${checked.computed.costTier})`);
    const existing = await this.content.recipes.findOne({ slug: r.slug }).lean<RecipeDoc>();
    if (existing?.deletedAt) warnings.push('this recipe is retired; publishing restores it');
    const safetyChanges: string[] = [];
    if (!existing) safetyChanges.push('new recipe');
    else if (checked) safetyChanges.push(...safetyDiff('', existing, checked.computed));
    return {
      normalized: r,
      errors,
      warnings,
      safetyChanges,
      ...(checked
        ? {
            derived: {
              dietType: checked.computed.dietType,
              jainFriendly: checked.computed.jainFriendly,
              allergens: checked.computed.allergens,
              flags: checked.computed.flags,
              uncertaintyPct: checked.computed.uncertaintyPct,
              costTier: r.costTier ?? checked.computed.costTier,
              per100g: checked.computed.per100g,
              perServing: checked.perServing,
              defaultServingGrams: checked.defaultServingGrams,
            },
          }
        : {}),
    };
  }

  async publish(data: Data, meta: CmsMeta, session: ClientSession) {
    const r = RecipeContentSchema.parse(data);
    const live = await this.content.load(session);
    const current = this.content.contentOf(live);
    const check = checkNutritionContent(current.foods, [r]);
    const checked = check.recipes[0];
    if (!checked)
      throw new Error(`recipe ${r.slug} no longer validates: ${check.problems.join('; ')}`);
    const idOf = new Map(live.foods.map((f) => [f.slug, f._id]));
    const ingredients = r.ingredients.map((i) => ({
      foodId: idOf.get(i.food) as Types.ObjectId,
      grams: i.grams,
      ...(i.optional ? { optional: true } : {}),
    }));
    const now = new Date();
    await this.content.recipes.updateOne(
      { slug: r.slug },
      {
        $set: {
          ...recipeFields(r, checked.computed, ingredients),
          status: 'published',
          cms: meta,
          reviewedBy: meta.updatedBy,
          updatedAt: now,
        },
        $unset: { deletedAt: 1 },
        $setOnInsert: { schemaVersion: 1, createdAt: now },
      },
      { upsert: true, session, timestamps: false },
    );
    return { extraPaths: [] };
  }

  async retire(key: string, meta: CmsMeta) {
    await this.content.recipes.updateOne(
      { slug: key },
      { $set: { deletedAt: new Date(), status: 'draft', cms: meta } },
    );
  }

  async restore(key: string, meta: CmsMeta) {
    const doc = await this.content.recipes.findOne({ slug: key }).lean<RecipeDoc>();
    if (doc) {
      const missing = await this.content.foods.countDocuments({
        _id: { $in: doc.ingredients.map((i) => i.foodId) },
        deletedAt: { $exists: true },
      });
      if (missing)
        throw new RetireBlockedError('Some ingredients are retired; restore them first.');
    }
    await this.content.recipes.updateOne(
      { slug: key },
      { $set: { status: 'published', cms: meta }, $unset: { deletedAt: 1 } },
    );
  }

  webPaths(key: string) {
    return [`/recipes/${key}`, `/hi/recipes/${key}`, '/sitemap.xml'];
  }
}

function summaryOf(d: FoodDoc | RecipeDoc): LiveSummary {
  return {
    key: d.slug,
    name: d.name.en,
    status: d.deletedAt ? 'retired' : 'published',
    source: d.cms?.source ?? 'import',
    revision: d.cms?.revision ?? null,
    updatedAt: d.updatedAt,
  };
}

async function countsOf(model: FoodModel | RecipeModel) {
  const m = model as unknown as Model<FoodDoc>;
  const [published, retired] = await Promise.all([
    m.countDocuments({ deletedAt: { $exists: false } }),
    m.countDocuments({ deletedAt: { $exists: true } }),
  ]);
  return { published, retired };
}

// ----- achievements ------------------------------------------------------------------------

type AchievementLean = AchievementDoc & { updatedAt?: Date };

export class AchievementAdapter implements ContentAdapter {
  readonly type = 'achievements' as const;
  constructor(private readonly model: Model<AchievementDoc>) {}

  keyOf(data: unknown) {
    const code = (data as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : undefined;
  }

  private toContent(d: AchievementDoc): Data {
    const data = {
      code: d.code,
      category: d.category,
      metric: d.metric,
      threshold: d.threshold,
      icon: d.icon,
      title: d.title,
      description: d.description,
    };
    const parsed = AchievementContent.safeParse(plain(data));
    return parsed.success ? parsed.data : plain(data);
  }

  async live(key: string): Promise<LiveItem | null> {
    const doc = await this.model.findOne({ code: key }).lean<AchievementLean>();
    if (!doc) return null;
    return {
      key,
      name: doc.title.en,
      status: doc.active ? 'published' : 'retired',
      data: this.toContent(doc),
      ...(doc.cms ? { cms: doc.cms } : {}),
      ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
    };
  }

  async list(query: ListQuery) {
    const filter = {
      ...(query.status ? { active: query.status === 'published' } : {}),
      ...textQuery(query.q, ['code', 'title.en', 'title.hi']),
    };
    const [docs, total] = await Promise.all([
      pageOf(query, this.model.find(filter).sort({ order: 1 })).lean<AchievementLean[]>(),
      this.model.countDocuments(filter),
    ]);
    return {
      items: docs.map((d) => ({
        key: d.code,
        name: d.title.en,
        status: d.active ? ('published' as const) : ('retired' as const),
        source: d.cms?.source ?? 'import',
        revision: d.cms?.revision ?? null,
        updatedAt: d.updatedAt ?? null,
      })),
      total,
    };
  }

  async counts() {
    const [published, retired] = await Promise.all([
      this.model.countDocuments({ active: true }),
      this.model.countDocuments({ active: false }),
    ]);
    return { published, retired };
  }

  async validate(data: unknown, key: string): Promise<Validation> {
    const errors = keyCheck(data, 'code', key);
    const parsed = AchievementContent.safeParse(data);
    if (!parsed.success)
      return { errors: [...errors, ...zodErrors(parsed.error)], warnings: [], safetyChanges: [] };
    const warnings: string[] = [];
    const existing = await this.model.findOne({ code: key }, { active: 1 }).lean<AchievementDoc>();
    if (existing && !existing.active)
      warnings.push('this badge is retired; publishing restores it');
    return { normalized: parsed.data, errors, warnings, safetyChanges: [] };
  }

  async publish(data: Data, meta: CmsMeta, session: ClientSession) {
    const a = AchievementContent.parse(data);
    const existing = await this.model
      .findOne({ code: a.code }, { order: 1 })
      .session(session)
      .lean<AchievementDoc>();
    let order = existing?.order;
    if (order === undefined) {
      const last = await this.model
        .findOne({}, { order: 1 })
        .sort({ order: -1 })
        .session(session)
        .lean<AchievementDoc>();
      order = (last?.order ?? -1) + 1;
    }
    await this.model.updateOne(
      { code: a.code },
      { $set: { ...a, order, active: true, contentHash: hashOf(a, order), cms: meta } },
      { upsert: true, session },
    );
    return { extraPaths: [] };
  }

  async retire(key: string, meta: CmsMeta) {
    await this.model.updateOne({ code: key }, { $set: { active: false, cms: meta } });
  }

  async restore(key: string, meta: CmsMeta) {
    await this.model.updateOne({ code: key }, { $set: { active: true, cms: meta } });
  }

  webPaths() {
    return [];
  }
}

/** A retire/restore the content graph doesn't allow (409). */
export class RetireBlockedError extends Error {}

export function buildAdapters(models: {
  exercises: ExerciseModel;
  foods: FoodModel;
  recipes: RecipeModel;
  achievements: Model<AchievementDoc>;
}): Record<ContentType, ContentAdapter> {
  const nutrition = new NutritionContent(models.foods, models.recipes);
  return {
    exercises: new ExerciseAdapter(models.exercises),
    foods: new FoodAdapter(nutrition),
    recipes: new RecipeAdapter(nutrition),
    achievements: new AchievementAdapter(models.achievements),
  };
}
