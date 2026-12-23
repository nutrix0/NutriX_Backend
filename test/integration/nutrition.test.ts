import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices, type Services } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { IdempotencyRecord } from '../../src/core/http/idempotency.js';
import { addDays, localDateIn } from '../../src/engine/workout/session.js';
import { Consent } from '../../src/modules/consents/consent.model.js';
import { HealthProfile } from '../../src/modules/health/health-profile.model.js';
import { FoodLogEntry, WaterEntry } from '../../src/modules/nutrition/food-log.model.js';
import { Food, Recipe } from '../../src/modules/nutrition/food.model.js';
import { MealPlan } from '../../src/modules/nutrition/meal-plan.model.js';
import { mondayOf } from '../../src/modules/nutrition/meal-plan.service.js';
import { importNutrition } from '../../src/modules/nutrition/nutrition-import.js';
import { Profile } from '../../src/modules/profile/profile.model.js';
import { UserKey } from '../../src/modules/security/user-key.model.js';
import { TargetsRecord } from '../../src/modules/targets/targets.model.js';
import { User } from '../../src/modules/users/user.model.js';
import { WorkoutPlan } from '../../src/modules/workouts/workout-plan.model.js';
import { WorkoutSession } from '../../src/modules/workouts/workout-session.model.js';
import {
  ADULT_DOB,
  CURRENT_CONSENTS,
  testAdapters,
  testServicesEnv,
} from '../helpers/auth-fixtures.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';

interface Migration {
  up: (db: Db) => Promise<void>;
  down: (db: Db) => Promise<void>;
}
const loadMigration = async (file: string) =>
  (await import(path.resolve('migrations', file))) as Migration;
const MIGRATIONS = [
  '20261222000000-system-config-baseline.js',
  '20261223000000-auth-onboarding.js',
  '20261223100000-fitness-targets.js',
  '20261224000000-workouts.js',
  '20261226000000-nutrition.js',
];

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;

const USER_MODELS = [
  User,
  Consent,
  Profile,
  UserKey,
  HealthProfile,
  TargetsRecord,
  WorkoutPlan,
  WorkoutSession,
  MealPlan,
  FoodLogEntry,
  WaterEntry,
  IdempotencyRecord,
] as unknown as mongoose.Model<object>[];

const RAW_FOODS: unknown = JSON.parse(readFileSync('content/foods.json', 'utf8'));
const RAW_RECIPES: unknown = JSON.parse(readFileSync('content/recipes.json', 'utf8'));
const importAll = () =>
  importNutrition({ foods: Food, recipes: Recipe }, RAW_FOODS, RAW_RECIPES, { reviewedBy: 'test' });

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_nutrition_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  await importAll();
}, 120_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of USER_MODELS) await model.deleteMany({});
  services = buildServices(testServicesEnv(), silentLogger, testAdapters());
  app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
});

const DIET = { type: 'vegetarian', mealsPerDay: 4, budget: 'medium' };
const STEPS = {
  basics: { displayName: 'Asha', sexForCalc: 'female' },
  body: { heightCm: 162, currentWeightKg: 68 },
  goal: { goal: 'weight_loss', targetWeightKg: 60 },
  activity: { activityLevel: 'light', experience: 'beginner' },
  workout: { location: 'home', daysPerWeek: 3, sessionMinutes: 30, equipment: ['yoga_mat'] },
  diet: DIET,
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function signUp(email = 'asha@example.com') {
  const res = await request(app).post('/v1/auth/register').send({
    email,
    password: 'correct horse battery',
    dob: ADULT_DOB,
    consents: CURRENT_CONSENTS,
    timezone: 'Asia/Kolkata',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { auth: bearer(res.body.accessToken as string), userId: res.body.user.id as string };
}

async function onboard(auth: Record<string, string>, diet: object = DIET) {
  for (const [step, data] of Object.entries({ ...STEPS, diet })) {
    const res = await request(app).patch(`/v1/onboarding/steps/${step}`).set(auth).send(data);
    expect(res.status, `${step}: ${JSON.stringify(res.body)}`).toBe(200);
  }
  await request(app).post('/v1/onboarding/complete').set(auth).expect(200);
}

async function ready(email?: string, diet?: object) {
  const user = await signUp(email);
  await onboard(user.auth, diet);
  return user;
}

async function screen(auth: Record<string, string>, conditions: string[]) {
  await request(app)
    .put('/v1/privacy/consents/health_data_processing')
    .set(auth)
    .send({ granted: true, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion })
    .expect(200);
  const res = await request(app)
    .put('/v1/health-profile')
    .set(auth)
    .send({
      readiness: {
        heart_condition: false,
        chest_pain: false,
        dizziness: false,
        other_chronic_condition: conditions.length > 0,
        chronic_medication: false,
        bone_joint_problem: false,
        medically_supervised_only: false,
      },
      conditions,
      medications: [],
      injuries: [],
      pregnancy: 'none',
    });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const today = () => localDateIn('Asia/Kolkata', new Date());
const itemId = async (slug: string) => {
  const doc = (await Food.findOne({ slug }).lean()) ?? (await Recipe.findOne({ slug }).lean());
  return doc!._id.toHexString();
};

interface PlanBody {
  id: string;
  etag: string;
  version: number;
  status: string;
  source: string;
  weekStart: string;
  days: {
    localDate: string;
    meals: { slot: string; items: { itemId: string; quantity: number; servingKey: string }[] }[];
  }[];
}

const foodEntry = (over: Record<string, unknown> = {}) => ({
  clientId: ulid(),
  localDate: today(),
  slot: 'breakfast',
  kind: 'food',
  servingKey: '100g',
  quantity: 1,
  source: 'search',
  loggedAt: new Date().toISOString(),
  clientUpdatedAt: new Date().toISOString(),
  ...over,
});

const sync = (auth: Record<string, string>, body: object, key = ulid()) =>
  request(app).post('/v1/nutrition/sync').set(auth).set('Idempotency-Key', key).send(body);

describe('migration and content', () => {
  it('declares the same indexes as the models, and down refuses user data', async () => {
    for (const model of [Food, Recipe, MealPlan, FoodLogEntry, WaterEntry]) {
      const diff = await (model as unknown as mongoose.Model<object>).diffIndexes();
      expect(diff, model.modelName).toEqual({ toDrop: [], toCreate: [] });
    }
    await ready();
    const migration = await loadMigration('20261226000000-nutrition.js');
    await expect(migration.down(db)).rejects.toThrow(/meal_plans/);
  });

  it('imports idempotently and computes recipe nutrition from ingredients', async () => {
    const again = await importAll();
    expect(again.foods.created + again.foods.updated).toBe(0);
    expect(again.recipes.created + again.recipes.updated).toBe(0);
    expect(again.foods.unchanged).toBe(await Food.countDocuments());
    const phulka = await Recipe.findOne({ slug: 'phulka' }).lean();
    const atta = await Food.findOne({ slug: 'wheat-flour-whole' }).lean();
    expect(phulka!.ingredients[0]!.foodId.equals(atta!._id)).toBe(true);
    // 240 g atta → 320 g cooked: per-100 g energy is atta's scaled by 240/320.
    expect(phulka!.per100g.kcal).toBeCloseTo((atta!.per100g.kcal * 240) / 320, -1);
    expect(phulka!.dietType).toBe('vegan');
    expect(phulka!.allergens).toContain('gluten');
    await expect(
      importNutrition({ foods: Food, recipes: Recipe }, [{ slug: 'Bad Slug' }], []),
    ).rejects.toThrow();
  });
});

describe('food library', () => {
  it('searches public foods by Hinglish alias and Hindi, with a public cache', async () => {
    const res = await request(app).get('/v1/public/foods').query({ q: 'atta', limit: 5 });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/public/);
    expect(res.body.items[0]).toMatchObject({ slug: 'wheat-flour-whole', kind: 'food' });
    expect(res.body.items[0].safeForUser).toBeUndefined();
    const hindi = await request(app)
      .get('/v1/public/foods')
      .set('Accept-Language', 'hi')
      .query({ q: 'फुलका' });
    expect(hindi.body.items[0].slug).toBe('phulka');
    expect(hindi.body.items[0].name).toMatch(/[\u0900-\u097F]/);
    const recipes = await request(app)
      .get('/v1/public/foods')
      .query({ kind: 'recipe', slot: 'breakfast', limit: 100 });
    expect(recipes.body.items.length).toBeGreaterThan(5);
    expect(recipes.body.items.every((r: { kind: string }) => r.kind === 'recipe')).toBe(true);
  });

  it('serves food and recipe pages', async () => {
    const food = await request(app).get('/v1/public/foods/wheat-flour-whole');
    expect(food.status).toBe(200);
    expect(food.body.servings.some((s: { key: string }) => s.key === '100g')).toBe(true);
    expect(food.body.quality.source).toBe('USDA_SR');
    const recipe = await request(app).get('/v1/public/recipes/phulka');
    expect(recipe.status).toBe(200);
    expect(recipe.body.recipe.ingredients[0]).toMatchObject({
      slug: 'wheat-flour-whole',
      grams: 240,
    });
    expect(recipe.body.recipe.steps.length).toBeGreaterThan(0);
    expect((await request(app).get('/v1/public/recipes/wheat-flour-whole')).status).toBe(404);
    expect((await request(app).get('/v1/public/foods/nope')).status).toBe(404);
  });

  it('flags items that break the signed-in user’s diet and allergies', async () => {
    const { auth } = await ready('veg@example.com', { ...DIET, allergies: ['peanut'] });
    const chicken = await request(app).get('/v1/foods/chicken-breast').set(auth);
    expect(chicken.status).toBe(200);
    expect(chicken.body.safeForUser).toBe(false);
    expect(chicken.body.reasons[0].kind).toBe('diet');
    const peanuts = await request(app).get('/v1/foods/peanuts').set(auth);
    expect(peanuts.body.reasons.map((r: { kind: string }) => r.kind)).toContain('allergen');
    const suitable = await request(app)
      .get('/v1/foods')
      .set(auth)
      .query({ q: 'chicken', suitableOnly: 'true' });
    expect(suitable.body.items.every((i: { safeForUser: boolean }) => i.safeForUser)).toBe(true);
    expect(suitable.body.items.some((i: { slug: string }) => i.slug === 'chicken-breast')).toBe(
      false,
    );
    expect((await request(app).get('/v1/foods')).status).toBe(401);
  });

  it('answers 503 when the library is empty, without failing onboarding', async () => {
    await Food.updateMany({}, { $set: { status: 'draft' } });
    await Recipe.updateMany({}, { $set: { status: 'draft' } });
    try {
      services = buildServices(testServicesEnv(), silentLogger, testAdapters());
      app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
      const { auth } = await ready();
      expect(await MealPlan.countDocuments()).toBe(0);
      const res = await request(app).get('/v1/meal-plans/current').set(auth);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('NUTRITION_LIBRARY_UNAVAILABLE');
    } finally {
      await Food.updateMany({}, { $set: { status: 'published' } });
      await Recipe.updateMany({}, { $set: { status: 'published' } });
    }
  });
});

describe('meal plans', () => {
  it('needs onboarding, then builds this week’s plan on onboarding', async () => {
    const { auth } = await signUp();
    const early = await request(app).get('/v1/meal-plans/current').set(auth);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('ONBOARDING_INCOMPLETE');
    await onboard(auth);
    expect(await MealPlan.countDocuments({ status: 'active' })).toBe(1);

    const res = await request(app).get('/v1/meal-plans/current').set(auth);
    expect(res.status).toBe(200);
    const plan = res.body as PlanBody & {
      validation: { valid: boolean };
      stale: boolean;
      targets: { kcal: number };
    };
    expect(res.headers.etag).toBe(plan.etag);
    expect(plan.weekStart).toBe(mondayOf(today()));
    expect(plan.days).toHaveLength(7);
    expect(plan.validation.valid).toBe(true);
    expect(plan.stale).toBe(false);
    expect(plan.targets.kcal).toBeGreaterThan(1000);
    expect(plan.days[0]!.meals).toHaveLength(4);
    // Every item suits a vegetarian.
    const ids = plan.days.flatMap((d) => d.meals.flatMap((m) => m.items.map((i) => i.itemId)));
    const items = [
      ...(await Food.find({ _id: { $in: ids } }).lean()),
      ...(await Recipe.find({ _id: { $in: ids } }).lean()),
    ];
    expect(items.every((i) => i.dietType === 'vegetarian' || i.dietType === 'vegan')).toBe(true);

    const again = await request(app).get('/v1/meal-plans/current').set(auth);
    expect(again.body.id).toBe(plan.id);

    const day = await request(app)
      .get(`/v1/meal-plans/${plan.id}/days/${plan.weekStart}`)
      .set(auth);
    expect(day.status).toBe(200);
    expect(day.body.meals[0].items[0].name).toBeTruthy();
    expect(
      (await request(app).get(`/v1/meal-plans/${plan.id}/days/2020-01-01`).set(auth)).status,
    ).toBe(404);

    const list = await request(app).get('/v1/meal-plans').set(auth);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].days).toBeUndefined();

    const shopping = await request(app)
      .get(`/v1/meal-plans/${plan.id}/shopping-list`)
      .set(auth)
      .query({ from: plan.weekStart, to: addDays(plan.weekStart, 2) });
    expect(shopping.status).toBe(200);
    expect(shopping.body.days).toBe(3);
    expect(shopping.body.groups.length).toBeGreaterThan(2);
    expect(shopping.body.groups[0].items[0].grams).toBeGreaterThan(0);
  });

  it('hides other users’ plans', async () => {
    const { auth } = await ready();
    const plan = (await request(app).get('/v1/meal-plans/current').set(auth)).body as PlanBody;
    const other = await ready('ravi@example.com');
    expect((await request(app).get(`/v1/meal-plans/${plan.id}`).set(other.auth)).status).toBe(404);
  });

  it('swaps an item for an alternative with If-Match', async () => {
    const { auth } = await ready();
    const plan = (await request(app).get('/v1/meal-plans/current').set(auth)).body as PlanBody;
    const day = plan.days[1]!;
    const meal = day.meals.find((m) => m.slot === 'lunch')!;
    const base = `/v1/meal-plans/${plan.id}/days/${day.localDate}/meals/lunch/items/0`;
    const alts = await request(app).get(`${base}/alternatives`).set(auth);
    expect(alts.status).toBe(200);
    expect(alts.body.alternatives.length).toBeGreaterThan(0);
    const choice = alts.body.alternatives[0].itemId as string;
    expect(meal.items.map((i) => i.itemId)).not.toContain(choice);

    expect(
      (await request(app).post(`${base}/swap`).set(auth).send({ itemId: choice })).status,
    ).toBe(428);
    const stale = await request(app)
      .post(`${base}/swap`)
      .set(auth)
      .set('If-Match', '"v99"')
      .send({ itemId: choice });
    expect(stale.status).toBe(412);

    const unsafe = await request(app)
      .post(`${base}/swap`)
      .set(auth)
      .set('If-Match', plan.etag)
      .send({ itemId: await itemId('chicken-breast') });
    expect(unsafe.status).toBe(422);
    expect(unsafe.body.code).toBe('MEAL_PLAN_INVALID');

    const swapped = await request(app)
      .post(`${base}/swap`)
      .set(auth)
      .set('If-Match', plan.etag)
      .send({ itemId: choice });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(200);
    expect(swapped.body.version).toBe(plan.version + 1);
    expect(swapped.body.source).toBe('template_adjusted');
    expect(swapped.headers.etag).toBe(`"v${plan.version + 1}"`);
    const swappedMeal = (swapped.body as PlanBody).days[1]!.meals.find((m) => m.slot === 'lunch')!;
    expect(swappedMeal.items[0]!.itemId).toBe(choice);
    // The old ETag no longer works.
    const replay = await request(app)
      .post(`${base}/swap`)
      .set(auth)
      .set('If-Match', plan.etag)
      .send({ itemId: choice });
    expect(replay.status).toBe(412);
  });

  it('changes a portion and rejects unknown servings', async () => {
    const { auth } = await ready();
    const plan = (await request(app).get('/v1/meal-plans/current').set(auth)).body as PlanBody;
    const day = plan.days[0]!;
    const item = day.meals[0]!.items[0]!;
    const url = `/v1/meal-plans/${plan.id}/days/${day.localDate}/meals/${day.meals[0]!.slot}/items/0`;
    const bad = await request(app)
      .patch(url)
      .set(auth)
      .set('If-Match', plan.etag)
      .send({ quantity: 1, servingKey: 'bucket' });
    expect(bad.status).toBe(400);
    const res = await request(app)
      .patch(url)
      .set(auth)
      .set('If-Match', plan.etag)
      .send({ quantity: item.quantity + 0.5 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as PlanBody).days[0]!.meals[0]!.items[0]!.quantity).toBe(item.quantity + 0.5);
    expect((await request(app).patch(url).set(auth).send({ quantity: 1 })).status).toBe(428);
  });

  it('regenerates: one active plan, the old one archived', async () => {
    const { auth } = await ready();
    const first = (await request(app).get('/v1/meal-plans/current').set(auth)).body as PlanBody;
    const res = await request(app).post('/v1/meal-plans/regenerate').set(auth);
    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe(first.id);
    expect(res.body.weekStart).toBe(first.weekStart);
    expect(await MealPlan.countDocuments({ status: 'active' })).toBe(1);
    expect((await MealPlan.findById(first.id).lean())!.status).toBe('archived');
    const archived = await request(app)
      .post(
        `/v1/meal-plans/${first.id}/days/${first.days[0]!.localDate}/meals/${first.days[0]!.meals[0]!.slot}/items/0/swap`,
      )
      .set(auth)
      .set('If-Match', `"v${first.version + 1}"`)
      .send({ itemId: first.days[0]!.meals[0]!.items[0]!.itemId });
    expect(archived.status).toBe(409);
  });

  it('builds one plan when two requests race', async () => {
    const { auth } = await ready();
    await MealPlan.deleteMany({});
    const [a, b] = await Promise.all([
      request(app).get('/v1/meal-plans/current').set(auth),
      request(app).get('/v1/meal-plans/current').set(auth),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.id).toBe(b.body.id);
    expect(await MealPlan.countDocuments()).toBe(1);
  });

  it('hides calorie numbers after an eating-disorder screen and marks the plan stale', async () => {
    const { auth } = await ready();
    await screen(auth, ['eating_disorder_history']);
    const res = await request(app).get('/v1/meal-plans/current').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.display.showCalorieNumbers).toBe(false);
    expect(res.body.targets.kcal).toBeNull();
    expect(res.body.days[0].totals.kcal).toBeNull();
    expect(res.body.days[0].meals[0].items[0].nutrients.kcal).toBeNull();
    expect(res.body.days[0].meals[0].items[0].nutrients.proteinG).toBeGreaterThan(0);
    expect(res.body.stale).toBe(true);
    const day = await request(app).get('/v1/nutrition/day').set(auth);
    expect(day.body.totals.kcal).toBeNull();
    expect(day.body.progress.kcal).toBeNull();
    expect(day.body.kcalRange).toBeNull();
  });
});

describe('food logging', () => {
  it('syncs entries idempotently with server-computed nutrients', async () => {
    const { auth } = await ready();
    const atta = await itemId('wheat-flour-whole');
    const entry = foodEntry({ itemId: atta, servingKey: '100g', quantity: 2 });

    expect(
      (
        await request(app)
          .post('/v1/nutrition/sync')
          .set(auth)
          .send({ foodEntries: [entry] })
      ).status,
    ).toBe(400);
    const key = ulid();
    const res = await sync(auth, { foodEntries: [entry] }, key);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const result = res.body.foodResults[0];
    expect(result.status).toBe('created');
    const per100 = (await Food.findById(atta).lean())!.per100g;
    expect(result.entry.grams).toBe(200);
    expect(result.entry.nutrients.kcal).toBeCloseTo(per100.kcal * 2, 0);
    expect(result.entry.name).toBe('Whole-wheat flour (atta)');

    const replay = await sync(auth, { foodEntries: [entry] }, key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect((await sync(auth, { foodEntries: [{ ...entry, quantity: 3 }] }, key)).status).toBe(422);

    expect((await sync(auth, { foodEntries: [entry] })).body.foodResults[0].status).toBe(
      'unchanged',
    );
    const later = new Date(Date.now() + 60_000).toISOString();
    const updated = await sync(auth, {
      foodEntries: [{ ...entry, quantity: 1, clientUpdatedAt: later }],
    });
    expect(updated.body.foodResults[0].status).toBe('updated');
    expect(updated.body.foodResults[0].entry.grams).toBe(100);
    const older = await sync(auth, { foodEntries: [{ ...entry, quantity: 4 }] });
    expect(older.body.foodResults[0].status).toBe('stale');
    expect(older.body.foodResults[0].entry.grams).toBe(100);

    const tomb = await sync(auth, {
      foodEntries: [
        { ...entry, deleted: true, clientUpdatedAt: new Date(Date.now() + 120_000).toISOString() },
      ],
    });
    expect(tomb.body.foodResults[0].status).toBe('updated');
    expect(await FoodLogEntry.countDocuments({ deleted: false })).toBe(0);
  });

  it('rejects bad entries without failing the batch', async () => {
    const { auth } = await ready();
    const ok = foodEntry({ itemId: await itemId('wheat-flour-whole') });
    const res = await sync(auth, {
      foodEntries: [
        ok,
        foodEntry({ itemId: await itemId('wheat-flour-whole'), servingKey: 'bucket' }),
        foodEntry({ kind: 'recipe', itemId: await itemId('wheat-flour-whole') }),
        foodEntry({
          kind: 'custom',
          source: 'quick_add',
          customName: 'Thali',
          nutrients: { kcal: 3500 },
        }),
        foodEntry({
          kind: 'custom',
          source: 'quick_add',
          customName: 'Samosa',
          nutrients: { kcal: 900, proteinG: 5, carbsG: 30, fatG: 15 },
        }),
        foodEntry({ itemId: await itemId('wheat-flour-whole'), loggedAt: '2020-01-01T00:00:00Z' }),
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.foodResults.map((r: { status: string }) => r.status)).toEqual([
      'created',
      'rejected',
      'rejected',
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(res.body.foodResults[1].errors[0].path).toBe('servingKey');
    expect(res.body.foodResults[4].errors[0].message).toMatch(/protein, carbs and fat/);
    const bodyInvalid = await sync(auth, { foodEntries: [{ ...ok, clientId: 'not-a-ulid' }] });
    expect(bodyInvalid.status).toBe(400);
  });

  it('logs quick adds and water and summarises the day', async () => {
    const { auth } = await ready();
    const water = {
      clientId: ulid(),
      ml: 250,
      loggedAt: new Date().toISOString(),
      clientUpdatedAt: new Date().toISOString(),
    };
    const res = await sync(auth, {
      foodEntries: [
        foodEntry({
          kind: 'custom',
          source: 'quick_add',
          slot: 'lunch',
          customName: 'Office thali',
          nutrients: { kcal: 650, proteinG: 20, carbsG: 90, fatG: 22 },
        }),
        foodEntry({
          itemId: await itemId('phulka'),
          kind: 'recipe',
          servingKey: 'piece',
          quantity: 2,
          slot: 'dinner',
        }),
      ],
      waterEntries: [water, { ...water, clientId: ulid(), ml: 500 }],
    });
    expect(res.body.foodResults.every((r: { status: string }) => r.status === 'created')).toBe(
      true,
    );
    expect(res.body.waterResults.every((r: { status: string }) => r.status === 'created')).toBe(
      true,
    );
    expect((await sync(auth, { waterEntries: [water] })).body.waterResults[0].status).toBe(
      'unchanged',
    );

    const day = await request(app).get('/v1/nutrition/day').set(auth);
    expect(day.status).toBe(200);
    expect(day.body.localDate).toBe(today());
    expect(day.body.totals.kcal).toBeGreaterThan(650);
    expect(day.body.uncertaintyPct).toBeGreaterThan(0);
    expect(day.body.kcalRange.min).toBeLessThan(day.body.totals.kcal);
    expect(day.body.progress.proteinG.consumed).toBeGreaterThan(20);
    expect(day.body.water.ml).toBe(750);
    expect(day.body.water.targetMl).toBeGreaterThan(1000);
    const lunch = day.body.meals.find((m: { slot: string }) => m.slot === 'lunch');
    expect(lunch.entries[0]).toMatchObject({ name: 'Office thali', uncertaintyPct: 25 });
    expect(day.body.planned.meals.length).toBe(4);

    const entryId = lunch.entries[0].id as string;
    const other = await ready('ravi@example.com');
    expect(
      (await request(app).delete(`/v1/nutrition/entries/${entryId}`).set(other.auth)).status,
    ).toBe(404);
    expect((await request(app).delete(`/v1/nutrition/entries/${entryId}`).set(auth)).status).toBe(
      204,
    );
    expect((await request(app).delete(`/v1/nutrition/entries/${entryId}`).set(auth)).status).toBe(
      404,
    );
    const waterId = day.body.water.entries[0].id as string;
    expect((await request(app).delete(`/v1/nutrition/water/${waterId}`).set(auth)).status).toBe(
      204,
    );
    const after = await request(app).get('/v1/nutrition/day').set(auth);
    expect(after.body.meals.find((m: { slot: string }) => m.slot === 'lunch').entries).toHaveLength(
      0,
    );
    expect(after.body.water.ml).toBe(500);
  });

  it('logs a planned meal once, however often it is sent', async () => {
    const { auth } = await ready();
    const plan = (await request(app).get('/v1/meal-plans/current').set(auth)).body as PlanBody;
    const date = today();
    const meal = plan.days.find((d) => d.localDate === date)!.meals[0]!;
    const body = { clientId: ulid(), planId: plan.id, localDate: date, slot: meal.slot };
    const first = await request(app).post('/v1/nutrition/log-planned-meal').set(auth).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.foodResults).toHaveLength(meal.items.length);
    expect(first.body.foodResults.every((r: { status: string }) => r.status === 'created')).toBe(
      true,
    );
    const again = await request(app).post('/v1/nutrition/log-planned-meal').set(auth).send(body);
    expect(again.body.foodResults.every((r: { status: string }) => r.status === 'unchanged')).toBe(
      true,
    );
    expect(await FoodLogEntry.countDocuments()).toBe(meal.items.length);

    const day = await request(app).get('/v1/nutrition/day').set(auth).query({ date });
    expect(day.body.planned.meals.find((m: { slot: string }) => m.slot === meal.slot).logged).toBe(
      true,
    );
    expect(day.body.planned.meals.filter((m: { logged: boolean }) => m.logged)).toHaveLength(1);
    const missing = await request(app)
      .post('/v1/nutrition/log-planned-meal')
      .set(auth)
      .send({ ...body, localDate: '2020-01-01' });
    expect(missing.status).toBe(404);
  });

  it('lists recent items and daily history', async () => {
    const { auth } = await ready();
    const atta = await itemId('wheat-flour-whole');
    const yesterday = addDays(today(), -1);
    const at = new Date(Date.now() - 86_400_000).toISOString();
    await sync(auth, {
      foodEntries: [
        foodEntry({ itemId: atta }),
        foodEntry({ itemId: atta, localDate: yesterday, loggedAt: at, clientUpdatedAt: at }),
        foodEntry({ itemId: await itemId('phulka'), kind: 'recipe', servingKey: 'piece' }),
      ],
    }).expect(200);
    const recent = await request(app).get('/v1/nutrition/recent').set(auth);
    expect(recent.body.items[0]).toMatchObject({
      slug: 'wheat-flour-whole',
      timesLogged: 2,
      lastServingKey: '100g',
    });
    expect(recent.body.items).toHaveLength(2);

    const history = await request(app)
      .get('/v1/nutrition/history')
      .set(auth)
      .query({ from: addDays(today(), -6), to: today() });
    expect(history.status).toBe(200);
    expect(history.body.days).toHaveLength(7);
    expect(history.body.days.at(-1).entries).toBe(2);
    expect(history.body.days.at(-2).entries).toBe(1);
    expect(history.body.targets.proteinG).toBeGreaterThan(0);
    const tooLong = await request(app)
      .get('/v1/nutrition/history')
      .set(auth)
      .query({ from: addDays(today(), -100), to: today() });
    expect(tooLong.status).toBe(400);
  });

  it('keeps the device date unless it is more than a day off', async () => {
    const { auth } = await ready();
    const atta = await itemId('wheat-flour-whole');
    const res = await sync(auth, {
      foodEntries: [
        foodEntry({ itemId: atta, localDate: '2026-01-01' }),
        foodEntry({ itemId: atta }),
      ],
    });
    expect(res.body.foodResults[0].entry.localDate).toBe(today());
    expect(res.body.foodResults[1].entry.localDate).toBe(today());
  });
});
