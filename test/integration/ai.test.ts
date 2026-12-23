import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiJob } from '../../src/ai/generation/ai-job.model.js';
import type { StructuredRequest } from '../../src/ai/types.js';
import { AiUsage } from '../../src/ai/usage.model.js';
import { buildServices, type Services, type ServicesEnv } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { IdempotencyRecord } from '../../src/core/http/idempotency.js';
import { Consent } from '../../src/modules/consents/consent.model.js';
import { HealthProfile } from '../../src/modules/health/health-profile.model.js';
import { FoodLogEntry, WaterEntry } from '../../src/modules/nutrition/food-log.model.js';
import { Food, Recipe } from '../../src/modules/nutrition/food.model.js';
import { MealPlan } from '../../src/modules/nutrition/meal-plan.model.js';
import { importNutrition } from '../../src/modules/nutrition/nutrition-import.js';
import { Profile } from '../../src/modules/profile/profile.model.js';
import { UserKey } from '../../src/modules/security/user-key.model.js';
import { TargetsRecord } from '../../src/modules/targets/targets.model.js';
import { User } from '../../src/modules/users/user.model.js';
import { Exercise } from '../../src/modules/workouts/exercise.model.js';
import { importExercises } from '../../src/modules/workouts/exercise-import.js';
import { PersonalRecord } from '../../src/modules/workouts/personal-record.model.js';
import { WorkoutPlan } from '../../src/modules/workouts/workout-plan.model.js';
import { WorkoutSession } from '../../src/modules/workouts/workout-session.model.js';
import {
  ADULT_DOB,
  CURRENT_CONSENTS,
  testAdapters,
  testServicesEnv,
} from '../helpers/auth-fixtures.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';
import {
  ManualAiJobQueue,
  MemoryAiCounterStore,
  ScriptedProvider,
  type ScriptEntry,
} from '../support/ai.js';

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
  '20261228000000-ai.js',
];

const USER_MODELS = [
  User,
  Consent,
  Profile,
  UserKey,
  HealthProfile,
  TargetsRecord,
  WorkoutPlan,
  WorkoutSession,
  PersonalRecord,
  MealPlan,
  FoodLogEntry,
  WaterEntry,
  IdempotencyRecord,
  AiJob,
  AiUsage,
] as unknown as mongoose.Model<object>[];

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let provider: ScriptedProvider | undefined;
let queue: ManualAiJobQueue;
let counters: MemoryAiCounterStore;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_ai_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  await importNutrition(
    { foods: Food, recipes: Recipe },
    JSON.parse(readFileSync('content/foods.json', 'utf8')),
    JSON.parse(readFileSync('content/recipes.json', 'utf8')),
    { reviewedBy: 'test' },
  );
  await importExercises(Exercise, JSON.parse(readFileSync('content/exercises.json', 'utf8')), {
    reviewedBy: 'test',
  });
}, 120_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

/** Rebuilds the app; `script` = AI enabled with these answers, undefined = AI disabled. */
function setup(script?: ScriptEntry[], env: Partial<ServicesEnv> = {}) {
  provider = script ? new ScriptedProvider(script) : undefined;
  queue = new ManualAiJobQueue();
  counters = new MemoryAiCounterStore();
  services = buildServices(
    testServicesEnv(env),
    silentLogger,
    testAdapters({
      aiCounters: counters,
      aiJobs: queue,
      ...(provider ? { aiProvider: provider } : {}),
    }),
  );
  app = buildTestApp({ services });
}

beforeEach(async () => {
  for (const model of USER_MODELS) await model.deleteMany({});
  setup();
});

const runWorker = () => queue.drain((id) => services.planGeneration.run(id));

// ----- Users -----------------------------------------------------------------------------------

const STEPS = {
  basics: { displayName: 'Asha', sexForCalc: 'female' },
  body: { heightCm: 162, currentWeightKg: 68 },
  goal: { goal: 'weight_loss', targetWeightKg: 60 },
  activity: { activityLevel: 'light', experience: 'beginner' },
  workout: { location: 'home', daysPerWeek: 3, sessionMinutes: 30, equipment: ['yoga_mat'] },
  diet: { type: 'vegetarian', mealsPerDay: 4, budget: 'medium', cuisines: ['north_indian'] },
};

async function ready(email = 'asha@example.com', { aiConsent = true } = {}) {
  const res = await request(app).post('/v1/auth/register').send({
    email,
    password: 'correct horse battery',
    dob: ADULT_DOB,
    consents: CURRENT_CONSENTS,
    timezone: 'Asia/Kolkata',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const auth = { Authorization: `Bearer ${res.body.accessToken as string}` };
  for (const [step, data] of Object.entries(STEPS)) {
    const r = await request(app).patch(`/v1/onboarding/steps/${step}`).set(auth).send(data);
    expect(r.status, `${step}: ${JSON.stringify(r.body)}`).toBe(200);
  }
  await request(app).post('/v1/onboarding/complete').set(auth).expect(200);
  if (aiConsent) await consent(auth, 'ai_processing');
  return { auth, userId: res.body.user.id as string };
}

async function consent(auth: Record<string, string>, purpose: string, granted = true) {
  await request(app)
    .put(`/v1/privacy/consents/${purpose}`)
    .set(auth)
    .send({ granted, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion })
    .expect(200);
}

let keySeq = 0;
const generate = (
  auth: Record<string, string>,
  kind: 'meal-plans' | 'workout-plans',
  key = `key-${String(++keySeq)}-${String(Date.now())}`,
) => request(app).post(`/v1/${kind}/generate`).set(auth).set('Idempotency-Key', key).send();

// ----- Scripted model answers built from the catalogue the server actually sent -----------------

interface Row {
  code: string;
  roles: string[];
  slots: string[];
}

function catalogueRows(req: StructuredRequest<unknown>): { rows: Row[]; request: string } {
  const [catalogue, ask] = req.messages[0]!.content;
  const rows = catalogue!.text
    .split('\n')
    .filter((l) => /^[a-z]\d+ \|/.test(l))
    .map((l) => {
      const cols = l.split(' | ');
      return { code: cols[0]!, roles: cols[2]!.split('/'), slots: cols[3]!.split('/') };
    });
  return { rows, request: ask!.text };
}

/** A valid 7-day draft (what a well-behaved model returns). */
function goodMealDraft(req: StructuredRequest<unknown>) {
  const { rows, request: ask } = catalogueRows(req);
  const slots = [...ask.matchAll(/^- ([a-z_]+): about/gm)].map((m) => m[1]!);
  const recipe = (role: string, slot: string) =>
    rows.filter((r) => r.code.startsWith('r') && r.roles.includes(role) && r.slots.includes(slot));
  const mains = recipe('main', 'lunch').filter((r) => r.slots.includes('dinner'));
  const staples = recipe('staple', 'lunch');
  const breakfasts = [...recipe('complete', 'breakfast'), ...recipe('snack', 'breakfast')];
  const bfCodes = new Set(breakfasts.map((b) => b.code));
  const snacks = recipe('snack', 'evening_snack').filter((s) => !bfCodes.has(s.code));
  const half = Math.floor(mains.length / 2);
  return {
    days: Array.from({ length: 7 }, (_, d) => ({
      day: d + 1,
      meals: slots.map((slot) => {
        if (slot === 'breakfast') return { slot, items: [breakfasts[d % breakfasts.length]!.code] };
        if (slot === 'lunch')
          return { slot, items: [mains[d % mains.length]!.code, staples[0]!.code] };
        if (slot === 'dinner')
          return {
            slot,
            items: [mains[(d + half) % mains.length]!.code, staples[1 % staples.length]!.code],
          };
        return { slot, items: [snacks[d % snacks.length]!.code] };
      }),
    })),
  };
}

function goodWorkoutDraft(req: StructuredRequest<unknown>) {
  const [catalogue, ask] = req.messages[0]!.content;
  const rows = catalogue!.text
    .split('\n')
    .filter((l) => /^e\d+ \|/.test(l))
    .map((l) => {
      const cols = l.split(' | ');
      return { code: cols[0]!, pattern: cols[2]! };
    });
  const focuses = [...ask!.text.matchAll(/^- ([a-z_]+): (.+)$/gm)].map((m) => ({
    focus: m[1]!,
    patterns: m[2]!.split(', '),
  }));
  return {
    days: focuses.map(({ focus, patterns }) => {
      const picked: string[] = [];
      for (const p of patterns) {
        const row = rows.find((r) => r.pattern === p && !picked.includes(r.code));
        if (row) picked.push(row.code);
        if (picked.length === 6) break;
      }
      return { focus, exercises: picked };
    }),
  };
}

const good = (req: StructuredRequest<unknown> | object) => ({
  data: goodMealDraft(req as StructuredRequest<unknown>),
});
const withInventedCode = (req: StructuredRequest<unknown> | object) => {
  const draft = goodMealDraft(req as StructuredRequest<unknown>);
  draft.days[0]!.meals[0]!.items = ['r9999'];
  return { data: draft };
};

const structured = () => provider!.calls as StructuredRequest<unknown>[];

// ------------------------------------------------------------------------------------------------

describe('AI disabled (no API key)', () => {
  it('reports status and serves the standard plan immediately, clearly labelled', async () => {
    const { auth } = await ready();
    const status = await request(app).get('/v1/ai/status').set(auth).expect(200);
    expect(status.body).toMatchObject({ enabled: false, reason: 'not_configured', tier: 'free' });
    expect(status.body.quotas).toHaveLength(3);

    const res = await generate(auth, 'meal-plans');
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.headers.location).toBe(`/v1/ai/jobs/${res.body.id as string}`);
    expect(res.body).toMatchObject({
      kind: 'meal_plan',
      status: 'succeeded',
      progress: 100,
      result: { mode: 'template', fallbackReason: 'ai_unavailable', attempts: 0, model: null },
    });
    const plan = await request(app)
      .get(`/v1/meal-plans/${res.body.result.planId as string}`)
      .set(auth)
      .expect(200);
    expect(plan.body).toMatchObject({
      status: 'active',
      source: 'template',
      generation: { mode: 'template', fallbackReason: 'ai_unavailable', jobId: res.body.id },
    });
    // No model call, no ledger row, no quota used.
    expect(queue.ids).toEqual([]);
    expect(await AiUsage.countDocuments()).toBe(0);
    const after = await request(app).get('/v1/ai/status').set(auth);
    expect(after.body.quotas.every((q: { used: number }) => q.used === 0)).toBe(true);

    const workout = await generate(auth, 'workout-plans');
    expect(workout.status).toBe(202);
    expect(workout.body.result).toMatchObject({
      mode: 'template',
      fallbackReason: 'ai_unavailable',
    });
    const wp = await request(app)
      .get(`/v1/workout-plans/${workout.body.result.planId as string}`)
      .set(auth);
    expect(wp.body).toMatchObject({
      status: 'active',
      generation: { mode: 'template', fallbackReason: 'ai_unavailable' },
    });
  });

  it('plans built outside generation jobs carry no generation info', async () => {
    const { auth } = await ready();
    const plan = await request(app).get('/v1/meal-plans/current').set(auth).expect(200);
    expect(plan.body.generation).toBeNull();
  });
});

describe('request rules', () => {
  it('requires ai_processing consent', async () => {
    const { auth } = await ready('no-consent@example.com', { aiConsent: false });
    const res = await generate(auth, 'meal-plans');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CONSENT_REQUIRED');
    await consent(auth, 'ai_processing');
    await consent(auth, 'ai_processing', false);
    expect((await generate(auth, 'workout-plans')).body.code).toBe('CONSENT_REQUIRED');
  });

  it('requires an Idempotency-Key and replays the first response for retries', async () => {
    setup([good]);
    const { auth } = await ready();
    const missing = await request(app).post('/v1/meal-plans/generate').set(auth).send();
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const first = await generate(auth, 'meal-plans', 'retry-key-123');
    const again = await generate(auth, 'meal-plans', 'retry-key-123');
    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(await AiJob.countDocuments()).toBe(1);
    expect(queue.ids).toHaveLength(1);
  });

  it('jobs are private to their owner', async () => {
    const { auth } = await ready();
    const job = await generate(auth, 'meal-plans');
    const other = await ready('other@example.com');
    await request(app)
      .get(`/v1/ai/jobs/${job.body.id as string}`)
      .set(other.auth)
      .expect(404);
    await request(app).get('/v1/ai/jobs/not-an-id').set(auth).expect(400);
  });

  it('needs a finished onboarding', async () => {
    setup([good]);
    const res = await request(app).post('/v1/auth/register').send({
      email: 'new@example.com',
      password: 'correct horse battery',
      dob: ADULT_DOB,
      consents: CURRENT_CONSENTS,
      timezone: 'Asia/Kolkata',
    });
    const auth = { Authorization: `Bearer ${res.body.accessToken as string}` };
    await consent(auth, 'ai_processing');
    const gen = await generate(auth, 'meal-plans');
    expect(gen.status).toBe(409);
    expect(gen.body.code).toBe('ONBOARDING_INCOMPLETE');
    expect(provider!.calls).toHaveLength(0);
  });
});

describe('meal plan generation pipeline', () => {
  it('happy path: queued → worker → AI plan saved with provenance and metered', async () => {
    setup([good]);
    const { auth, userId } = await ready();
    const res = await generate(auth, 'meal-plans');
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      status: 'queued',
      stage: 'queued',
      progress: 0,
      result: null,
    });
    expect((await request(app).get('/v1/ai/status').set(auth)).body).toMatchObject({
      enabled: true,
      reason: null,
    });

    await runWorker();
    const job = await request(app)
      .get(`/v1/ai/jobs/${res.body.id as string}`)
      .set(auth)
      .expect(200);
    expect(job.body).toMatchObject({
      status: 'succeeded',
      stage: 'done',
      progress: 100,
      result: {
        mode: 'ai',
        model: 'claude-haiku-5-5',
        promptVersion: 'meal-plan@1',
        fallbackReason: null,
        attempts: 1,
      },
    });
    const plan = await request(app)
      .get(`/v1/meal-plans/${job.body.result.planId as string}`)
      .set(auth)
      .expect(200);
    expect(plan.body).toMatchObject({
      status: 'active',
      source: 'ai',
      generation: {
        mode: 'ai',
        model: 'claude-haiku-5-5',
        promptVersion: 'meal-plan@1',
        attempts: 1,
      },
    });
    expect(plan.body.validation.errors).toEqual([]);
    const stored = await MealPlan.findById(job.body.result.planId).lean();
    expect(stored!.generation!.pickAdherence).toBeGreaterThan(0.8);
    expect(stored!.generation!.validatorVersion).toBe('1.0.0');

    // What was sent: cached system prompt, cacheable catalogue, no PII.
    const [call] = structured();
    expect(call).toMatchObject({
      feature: 'meal_plan',
      model: 'claude-haiku-5-5',
      effort: 'medium',
    });
    expect(call!.serverFallback).toBe(false);
    expect(call!.system).toContain('meal planner of NutriX');
    expect(call!.messages[0]!.content[0]!.cache).toBe(true);
    const sent = JSON.stringify(call!.messages);
    expect(sent).not.toContain('Asha');
    expect(sent).not.toContain('asha@example.com');
    expect(sent).not.toContain(userId);

    const ledger = await AiUsage.find().lean();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      feature: 'meal_plan',
      requestedModel: 'claude-haiku-5-5',
      model: 'claude-haiku-5-5',
      promptVersion: 'meal-plan@1',
      attempt: 'initial',
      outcome: 'ok',
      inputTokens: 2_000,
      outputTokens: 1_000,
      costMicroUsd: 700,
    });
    expect(ledger[0]!.jobId!.toHexString()).toBe(res.body.id);
    const status = await request(app).get('/v1/ai/status').set(auth);
    expect(
      status.body.quotas.find((q: { feature: string }) => q.feature === 'meal_plan').used,
    ).toBe(1);
  });

  it('repair round: validator feedback goes back to the model once', async () => {
    setup([withInventedCode, good]);
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    const job = await AiJob.findById(res.body.id).lean();
    expect(job!.result).toMatchObject({ mode: 'ai', attempts: 2 });
    const [, repair] = structured();
    expect(repair!.model).toBe('claude-haiku-5-5');
    expect(repair!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(repair!.messages[1]!.content[0]!.text).toContain('r9999');
    expect(repair!.messages[2]!.content[0]!.text).toContain('"r9999" is not in the catalogue');
    expect((await AiUsage.find().lean()).map((u) => u.attempt)).toEqual(['initial', 'repair']);
  });

  it('escalation then template fallback when every attempt fails the checks', async () => {
    setup([withInventedCode, withInventedCode, withInventedCode]);
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    const job = await request(app)
      .get(`/v1/ai/jobs/${res.body.id as string}`)
      .set(auth);
    expect(job.body.result).toMatchObject({
      mode: 'template',
      fallbackReason: 'validation_failed',
      attempts: 3,
      promptVersion: 'meal-plan@1',
    });
    const escalation = structured()[2]!;
    expect(escalation.model).toBe('claude-sonnet-5-5');
    expect(escalation.serverFallback).toBe(true);
    expect(escalation.messages).toHaveLength(1);
    expect(escalation.messages[0]!.content.at(-1)!.text).toContain(
      'earlier answer had these problems',
    );
    const plan = await MealPlan.findById(job.body.result.planId).lean();
    expect(plan).toMatchObject({ status: 'active', source: 'template' });
    expect(plan!.generation).toMatchObject({
      mode: 'template',
      fallbackReason: 'validation_failed',
    });
    // The quota was used: three paid calls were made.
    const status = await request(app).get('/v1/ai/status').set(auth);
    expect(
      status.body.quotas.find((q: { feature: string }) => q.feature === 'meal_plan').used,
    ).toBe(1);
  });

  it('a refusal skips the repair round and goes to the escalation model', async () => {
    setup([{ refuse: 'general_harms' }, (req) => ({ ...good(req), model: 'claude-sonnet-5-5' })]);
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    const job = await AiJob.findById(res.body.id).lean();
    expect(job!.result).toMatchObject({ mode: 'ai', model: 'claude-sonnet-5-5', attempts: 2 });
    expect(structured()[1]!.serverFallback).toBe(true);
    const ledger = await AiUsage.find().sort({ createdAt: 1 }).lean();
    expect(ledger.map((u) => [u.outcome, u.refusalCategory ?? null])).toEqual([
      ['refused', 'general_harms'],
      ['ok', null],
    ]);
  });

  it('two refusals → standard plan with reason "refused"', async () => {
    setup([{ refuse: null }, { refuse: 'general_harms' }]);
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    expect((await AiJob.findById(res.body.id).lean())!.result).toMatchObject({
      mode: 'template',
      fallbackReason: 'refused',
      attempts: 2,
    });
  });

  it('provider outages fall back at once (no retry storm)', async () => {
    setup([{ fail: 'timeout' }]);
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    expect((await AiJob.findById(res.body.id).lean())!.result).toMatchObject({
      mode: 'template',
      fallbackReason: 'provider_error',
      attempts: 1,
    });
    expect(provider!.calls).toHaveLength(1);
  });

  it('cut-off or malformed output gets one retry with a note', async () => {
    setup([{ fail: 'max_tokens' }, { data: { days: 'nope' } }, good]);
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    expect((await AiJob.findById(res.body.id).lean())!.result).toMatchObject({
      mode: 'ai',
      attempts: 3,
    });
    const repair = structured()[1]!;
    expect(repair.messages).toHaveLength(1);
    expect(repair.messages[0]!.content.at(-1)!.text).toContain('did not match the JSON schema');
    expect((await AiUsage.find().lean()).map((u) => u.outcome)).toEqual([
      'max_tokens',
      'invalid_output',
      'ok',
    ]);
  });
});

describe('quotas and budget', () => {
  it('free tier: one AI plan a week (shared), then 429 with the reset time', async () => {
    setup([good]);
    const { auth } = await ready();
    expect((await generate(auth, 'meal-plans')).status).toBe(202);
    const meal = await generate(auth, 'meal-plans');
    expect(meal.status).toBe(429);
    expect(meal.body.code).toBe('AI_QUOTA_EXCEEDED');
    expect(Number(meal.headers['retry-after'])).toBeGreaterThan(0);
    expect(meal.headers['ai-quota-reset']).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    const workout = await generate(auth, 'workout-plans');
    expect(workout.status).toBe(429);
    expect(await AiJob.countDocuments()).toBe(1);
    // The template regenerate endpoint is never limited by AI quotas.
    await request(app).post('/v1/meal-plans/regenerate').set(auth).expect(201);
  });

  it('daily budget breaker: when spent, AI is off and jobs use the standard plan', async () => {
    setup([good], { AI_DAILY_BUDGET_USD: 0.001 });
    const { auth } = await ready();
    const today = new Date().toISOString().slice(0, 10);
    counters.values.set(`nutrix-test:ai:spend:${today}`, 1_000);
    const status = await request(app).get('/v1/ai/status').set(auth);
    expect(status.body).toMatchObject({ enabled: false, reason: 'budget_exhausted' });
    const res = await generate(auth, 'meal-plans');
    expect(res.body).toMatchObject({
      status: 'succeeded',
      result: { mode: 'template', fallbackReason: 'budget_exhausted', attempts: 0 },
    });
    expect(provider!.calls).toHaveLength(0);
    const after = await request(app).get('/v1/ai/status').set(auth);
    expect(after.body.quotas.find((q: { feature: string }) => q.feature === 'meal_plan').used).toBe(
      0,
    );
  });

  it('the breaker trips mid-job once spend reaches the budget', async () => {
    // Each scripted call costs 700 µUSD on Haiku; the budget is 500 µUSD.
    setup([withInventedCode, good], { AI_DAILY_BUDGET_USD: 0.0005 });
    const { auth } = await ready();
    const res = await generate(auth, 'meal-plans');
    await runWorker();
    expect((await AiJob.findById(res.body.id).lean())!.result).toMatchObject({
      mode: 'template',
      fallbackReason: 'budget_exhausted',
      attempts: 1,
    });
    expect(provider!.calls).toHaveLength(1);
    const today = new Date().toISOString().slice(0, 10);
    expect(counters.values.get(`nutrix-test:ai:spend:${today}`)).toBe(700);
  });

  it('a queue failure refunds the quota and reports 503', async () => {
    setup([good]);
    const { auth } = await ready();
    queue.fail = true;
    const res = await generate(auth, 'meal-plans');
    expect(res.status).toBe(503);
    const status = await request(app).get('/v1/ai/status').set(auth);
    expect(
      status.body.quotas.find((q: { feature: string }) => q.feature === 'meal_plan').used,
    ).toBe(0);
    expect((await AiJob.findOne().lean())!.status).toBe('failed');
  });
});

describe('workout plan generation', () => {
  it('AI ranks exercises; the builder prescribes; the plan is saved as "ai"', async () => {
    setup([(req) => ({ data: goodWorkoutDraft(req as StructuredRequest<unknown>) })]);
    const { auth } = await ready();
    const res = await generate(auth, 'workout-plans');
    await runWorker();
    const job = await request(app)
      .get(`/v1/ai/jobs/${res.body.id as string}`)
      .set(auth);
    expect(job.body.result).toMatchObject({
      mode: 'ai',
      promptVersion: 'workout-plan@1',
      attempts: 1,
    });
    const plan = await request(app)
      .get(`/v1/workout-plans/${job.body.result.planId as string}`)
      .set(auth)
      .expect(200);
    expect(plan.body).toMatchObject({
      status: 'active',
      source: 'ai',
      generation: { mode: 'ai', promptVersion: 'workout-plan@1' },
    });
    expect(plan.body.validation.valid).toBe(true);
    const call = structured()[0]!;
    expect(call.feature).toBe('workout_plan');
    expect(call.system).toContain('strength and conditioning coach');
    // Only eligible exercises: the user trains at home with a yoga mat.
    const stored = await WorkoutPlan.findById(job.body.result.planId).lean();
    expect(stored!.generation!.pickAdherence).toBeGreaterThan(0.3);
  });

  it('screening "no_ai_training_plan" (pregnancy) forces the standard plan without a model call', async () => {
    setup([good]);
    const { auth } = await ready();
    await consent(auth, 'health_data_processing');
    await request(app)
      .put('/v1/health-profile')
      .set(auth)
      .send({
        readiness: {
          heart_condition: false,
          chest_pain: false,
          dizziness: false,
          other_chronic_condition: false,
          chronic_medication: false,
          bone_joint_problem: false,
          medically_supervised_only: false,
        },
        conditions: [],
        medications: [],
        injuries: [],
        pregnancy: 'pregnant',
      })
      .expect(200);
    const res = await generate(auth, 'workout-plans');
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      status: 'succeeded',
      result: { mode: 'template', fallbackReason: 'screening_no_ai', attempts: 0 },
    });
    expect(provider!.calls).toHaveLength(0);
    expect(queue.ids).toHaveLength(0);
  });
});

describe('migration 20261228000000-ai', () => {
  it('declares the same indexes as the models, and down refuses a non-empty ledger', async () => {
    for (const model of [AiUsage, AiJob, MealPlan, WorkoutPlan]) {
      const diff = await (model as unknown as mongoose.Model<object>).diffIndexes();
      expect(diff, model.modelName).toEqual({ toDrop: [], toCreate: [] });
    }
    setup([good]);
    const { auth } = await ready();
    await generate(auth, 'meal-plans');
    await runWorker();
    const migration = await loadMigration('20261228000000-ai.js');
    await expect(migration.down(db)).rejects.toThrow(/ai_usage/);
  });

  it('rejects malformed ledger rows at the database', async () => {
    await expect(
      db.collection('ai_usage').insertOne({ userId: new mongoose.Types.ObjectId(), feature: 'x' }),
    ).rejects.toThrow(/validation/i);
  });
});
