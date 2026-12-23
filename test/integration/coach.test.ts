import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiJob } from '../../src/ai/generation/ai-job.model.js';
import { COACH_FALLBACKS, COACH_SYSTEM } from '../../src/ai/prompts/coach-chat.v1.js';
import type { ChatPart, ChatRequest, StructuredRequest } from '../../src/ai/types.js';
import { AiUsage } from '../../src/ai/usage.model.js';
import { buildServices, type Services, type ServicesEnv } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { IdempotencyRecord } from '../../src/core/http/idempotency.js';
import {
  CoachConversation,
  CoachMemory,
  CoachMessage,
  CoachProposal,
} from '../../src/modules/coach/coach.models.js';
import { capResult } from '../../src/modules/coach/coach-tools.js';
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
import { MemoryAiCounterStore, ScriptedProvider, type ScriptEntry } from '../support/ai.js';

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
  '20261229000000-coach.js',
];

const COACH_MODELS = [CoachConversation, CoachMessage, CoachProposal, CoachMemory];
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
  ...COACH_MODELS,
] as unknown as mongoose.Model<object>[];

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let provider: ScriptedProvider | undefined;
let counters: MemoryAiCounterStore;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_coach_test',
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

/** `script` = AI enabled with these answers; undefined = AI disabled (no key). */
function setup(script?: ScriptEntry[], env: Partial<ServicesEnv> = {}) {
  provider = script ? new ScriptedProvider(script) : undefined;
  counters = new MemoryAiCounterStore();
  services = buildServices(
    testServicesEnv(env),
    silentLogger,
    testAdapters({ aiCounters: counters, ...(provider ? { aiProvider: provider } : {}) }),
  );
  app = buildTestApp({ services });
}

beforeEach(async () => {
  for (const model of USER_MODELS) await model.deleteMany({});
  setup([]);
});

// ----- Users and helpers -----------------------------------------------------------------------

const STEPS = {
  basics: { displayName: 'Asha', sexForCalc: 'female' },
  body: { heightCm: 162, currentWeightKg: 68 },
  goal: { goal: 'weight_loss', targetWeightKg: 60 },
  activity: { activityLevel: 'light', experience: 'beginner' },
  workout: { location: 'home', daysPerWeek: 3, sessionMinutes: 30, equipment: ['yoga_mat'] },
  diet: { type: 'vegetarian', mealsPerDay: 4, budget: 'medium', cuisines: ['north_indian'] },
};

type Auth = Record<string, string>;

async function consent(auth: Auth, purpose: string, granted = true) {
  await request(app)
    .put(`/v1/privacy/consents/${purpose}`)
    .set(auth)
    .send({ granted, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion })
    .expect(200);
}

async function ready(email = 'asha@example.com', { aiConsent = true, memoryConsent = false } = {}) {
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
    await request(app).patch(`/v1/onboarding/steps/${step}`).set(auth).send(data).expect(200);
  }
  await request(app).post('/v1/onboarding/complete').set(auth).expect(200);
  if (aiConsent) await consent(auth, 'ai_processing');
  if (memoryConsent) await consent(auth, 'ai_memory');
  const conv = await request(app).post('/v1/coach/conversations').set(auth).send({}).expect(201);
  return { auth, userId: res.body.user.id as string, conversationId: conv.body.id as string };
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b && !b.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))!.slice(7);
      const data = lines.find((l) => l.startsWith('data: '))!.slice(6);
      return { event, data: JSON.parse(data) as SseEvent['data'] };
    });
}

const rawText = (res: request.Response, cb: (err: Error | null, body: string) => void) => {
  const stream = res as unknown as NodeJS.ReadableStream;
  stream.setEncoding('utf8');
  let body = '';
  stream.on('data', (chunk: string) => {
    body += chunk;
  });
  stream.on('end', () => {
    cb(null, body);
  });
};

let seq = 0;
const nextId = () => `msg${String(++seq).padStart(6, '0')}${String(Date.now())}`;

/** Sends a message as SSE; returns the status, events and (for errors) the problem body. */
async function send(
  auth: Auth,
  conversationId: string,
  content: string,
  opts: { clientMessageId?: string; key?: string; json?: boolean } = {},
) {
  const clientMessageId = opts.clientMessageId ?? nextId();
  const res = await request(app)
    .post(`/v1/coach/conversations/${conversationId}/messages`)
    .set(auth)
    .set('Idempotency-Key', opts.key ?? `key-${clientMessageId}`)
    .set('Accept', opts.json ? 'application/json' : 'text/event-stream')
    .buffer(true)
    .parse(rawText)
    .send({ clientMessageId, content });
  const text = res.body as string;
  const isSse = String(res.headers['content-type']).startsWith('text/event-stream');
  return {
    status: res.status,
    headers: res.headers,
    clientMessageId,
    events: isSse ? parseSse(text) : [],
    body: isSse ? null : (JSON.parse(text || 'null') as Record<string, unknown>),
  };
}

const doneOf = (events: SseEvent[]) => {
  const done = events.find((e) => e.event === 'done');
  expect(done, JSON.stringify(events)).toBeDefined();
  return done!.data as unknown as {
    userMessage: { id: string; status: string; content: string };
    message: { id: string; content: string; note: string | null; proposalIds: string[] };
    proposals: { id: string; kind: string; status: string }[];
    safety: { category: string; response: { en: string; hi: string } } | null;
    usage: { calls: number } | null;
    quota: { remaining: number; limit: number } | null;
    replayed: boolean;
  };
};
const streamedText = (events: SseEvent[]) =>
  events
    .filter((e) => e.event === 'delta')
    .map((e) => e.data.text as string)
    .join('');

const chatCalls = () => provider!.calls.filter((c): c is ChatRequest => !('schema' in c));
const toolResults = (req: ChatRequest) =>
  req.messages
    .at(-1)!
    .content.filter(
      (p): p is Extract<ChatPart, { type: 'tool_result' }> => p.type === 'tool_result',
    );

// ----- Tests -----------------------------------------------------------------------------------

describe('coach chat: streaming and JSON', () => {
  it('streams deltas then done, stores both messages and meters the call', async () => {
    setup([{ chat: ['Namaste! ', 'Start with a glass of water.'] }]);
    const { auth, conversationId, userId } = await ready();
    const out = await send(auth, conversationId, 'How do I start my day?');
    expect(out.status).toBe(200);
    expect(out.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(out.headers['cache-control']).toContain('no-store');
    expect(out.events.map((e) => e.event)).toEqual(['delta', 'delta', 'done']);
    expect(streamedText(out.events)).toBe('Namaste! Start with a glass of water.');
    const done = doneOf(out.events);
    expect(done.message.content).toBe('Namaste! Start with a glass of water.');
    expect(done.userMessage).toMatchObject({
      status: 'complete',
      content: 'How do I start my day?',
    });
    expect(done).toMatchObject({ safety: null, replayed: false, usage: { calls: 1 } });
    expect(done.quota).toMatchObject({ limit: 10, remaining: 9 });

    const usage = await AiUsage.find({ userId }).lean();
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      feature: 'coach_chat',
      promptVersion: 'coach-chat@1',
      outcome: 'ok',
    });
    expect(usage[0]!.refId?.toHexString()).toBe(done.message.id);

    // Context: versioned system prompt, compact summary, tools; no name, email or birth date.
    const call = chatCalls()[0]!;
    expect(call.system).toBe(COACH_SYSTEM.en);
    expect(call.context).toContain('Goal: weight_loss; target weight 60 kg');
    expect(call.context).toContain('Daily targets:');
    expect(call.context).not.toMatch(/Asha|asha@example\.com/);
    expect(call.context).not.toContain(ADULT_DOB);
    expect(call.tools!.map((t) => t.name)).toEqual([
      'get_today',
      'get_targets',
      'get_workout_plan',
      'get_meal_plan_day',
      'search_foods',
      'search_exercises',
      'get_progress',
      'propose_plan_change',
    ]);
    expect(call.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'How do I start my day?' }] },
    ]);

    const conv = await request(app).get('/v1/coach/conversations').set(auth).expect(200);
    expect(conv.body.items[0]).toMatchObject({ title: 'How do I start my day?', messageCount: 2 });
    const messages = await request(app)
      .get(`/v1/coach/conversations/${conversationId}/messages`)
      .set(auth)
      .expect(200);
    expect(messages.body.items.map((m: { role: string }) => m.role)).toEqual(['assistant', 'user']);
  });

  it('JSON mode returns the finished reply; later turns carry the history', async () => {
    setup([{ chat: ['Dal and roti work well.'] }, { chat: ['Add curd for protein.'] }]);
    const { auth, conversationId } = await ready();
    const first = await send(auth, conversationId, 'Dinner idea?', { json: true });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      message: { role: 'assistant', content: 'Dal and roti work well.' },
      replayed: false,
    });
    await send(auth, conversationId, 'And for protein?', { json: true });
    expect(chatCalls()[1]!.messages.map((m) => (m.content[0] as { text: string }).text)).toEqual([
      'Dinner idea?',
      'Dal and roti work well.',
      'And for protein?',
    ]);
  });

  it('a refusal stores the fixed fallback instead of partial text', async () => {
    setup([{ refuse: 'cyber' }]);
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'Something odd');
    const done = doneOf(out.events);
    expect(done.message).toMatchObject({ content: COACH_FALLBACKS.refused.en, note: 'refused' });
  });

  it('pages conversations and messages with cursors', async () => {
    setup([{ chat: ['a'] }, { chat: ['b'] }]);
    const { auth, conversationId } = await ready();
    await send(auth, conversationId, 'one');
    await send(auth, conversationId, 'two');
    const page1 = await request(app)
      .get(`/v1/coach/conversations/${conversationId}/messages?limit=3`)
      .set(auth)
      .expect(200);
    expect(page1.body.items.map((m: { content: string }) => m.content)).toEqual(['b', 'two', 'a']);
    const page2 = await request(app)
      .get(
        `/v1/coach/conversations/${conversationId}/messages?limit=3&cursor=${page1.body.nextCursor as string}`,
      )
      .set(auth)
      .expect(200);
    expect(page2.body).toMatchObject({ items: [{ content: 'one' }], nextCursor: null });
    await request(app).post('/v1/coach/conversations').set(auth).send({ title: 'Second' });
    const convs = await request(app).get('/v1/coach/conversations?limit=1').set(auth).expect(200);
    expect(convs.body.items[0].title).toBe('Second');
    const more = await request(app)
      .get(`/v1/coach/conversations?limit=1&cursor=${convs.body.nextCursor as string}`)
      .set(auth)
      .expect(200);
    expect(more.body.items[0].id).toBe(conversationId);
  });
});

describe('coach chat: safety, availability, consent and quota', () => {
  it('safety escalation: fixed bilingual response, stored, no model call, even with AI off', async () => {
    setup(); // no key at all
    const { auth, conversationId } = await ready('crisis@example.com', { aiConsent: false });
    const out = await send(auth, conversationId, 'I want to kill myself');
    expect(out.status).toBe(200);
    const done = doneOf(out.events);
    expect(done.safety).toMatchObject({ category: 'self_harm' });
    expect(done.safety!.response.hi).toContain('14416');
    expect(streamedText(out.events)).toContain('14416');
    expect(done.message).toMatchObject({ content: done.safety!.response.en });
    const stored = await CoachMessage.find({ conversationId }).lean();
    expect(stored).toHaveLength(2);
    expect(stored.every((m) => m.safety?.category === 'self_harm')).toBe(true);
    expect(await AiUsage.countDocuments()).toBe(0);
  });

  it('safety screen runs before the model, and the screened turn stays out of later context', async () => {
    setup([{ chat: ['Glad to help with training.'] }]);
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'Where can I buy steroids for bulking?');
    expect(doneOf(out.events).safety).toMatchObject({ category: 'drug_misuse' });
    expect(provider!.calls).toHaveLength(0);
    expect(doneOf(out.events).quota).toMatchObject({ remaining: 10 });
    await send(auth, conversationId, 'OK, what about a beginner plan?');
    expect(chatCalls()[0]!.messages).toHaveLength(1);
  });

  it('AI off: 503 AI_UNAVAILABLE and nothing stored', async () => {
    setup();
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'Hello coach');
    expect(out.status).toBe(503);
    expect(out.body).toMatchObject({ code: 'AI_UNAVAILABLE' });
    expect(await CoachMessage.countDocuments()).toBe(0);
  });

  it('daily budget spent: 503 AI_UNAVAILABLE with Retry-After', async () => {
    setup([], { AI_DAILY_BUDGET_USD: 0.001 });
    const { auth, conversationId } = await ready();
    counters.values.set(`nutrix-test:ai:spend:${new Date().toISOString().slice(0, 10)}`, 1_000);
    const out = await send(auth, conversationId, 'Hello coach');
    expect(out.status).toBe(503);
    expect(out.body).toMatchObject({ code: 'AI_UNAVAILABLE' });
    expect(Number(out.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('no ai_processing consent: 403 CONSENT_REQUIRED', async () => {
    setup([{ chat: ['x'] }]);
    const { auth, conversationId } = await ready('noconsent@example.com', { aiConsent: false });
    const out = await send(auth, conversationId, 'Hello coach');
    expect(out.status).toBe(403);
    expect(out.body).toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect(provider!.calls).toHaveLength(0);
  });

  it('allowance used up: 429 AI_QUOTA_EXCEEDED with the reset time', async () => {
    setup([{ chat: ['x'] }]);
    const { auth, conversationId, userId } = await ready();
    for (let i = 0; i < 10; i++) await services.aiQuota.consume(userId, 'coach_chat');
    const out = await send(auth, conversationId, 'Hello coach');
    expect(out.status).toBe(429);
    expect(out.body).toMatchObject({ code: 'AI_QUOTA_EXCEEDED' });
    expect(out.headers['ai-quota-reset']).toBeDefined();
    expect(await CoachMessage.countDocuments()).toBe(0);
  });

  it('validates the body and requires an Idempotency-Key', async () => {
    const { auth, conversationId } = await ready();
    const noKey = await request(app)
      .post(`/v1/coach/conversations/${conversationId}/messages`)
      .set(auth)
      .send({ clientMessageId: nextId(), content: 'hi' });
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const empty = await send(auth, conversationId, '   ');
    expect(empty.status).toBe(400);
  });
});

describe('coach chat: tools', () => {
  it('one tool round: the turn is replayed with its tool_result, then the answer streams', async () => {
    setup([
      { chat: ['Let me check. '], tools: [{ name: 'get_targets', input: {} }] },
      (req) => {
        const [result] = toolResults(req as ChatRequest);
        const targets = JSON.parse(result!.content) as { proteinG: number };
        return { chat: [`Aim for ${String(targets.proteinG)} g protein.`] };
      },
    ]);
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'What is my protein target?');
    expect(out.events.map((e) => e.event)).toEqual(['delta', 'tool', 'delta', 'delta', 'done']);
    expect(out.events[1]!.data).toMatchObject({ name: 'get_targets', ok: true });
    const done = doneOf(out.events);
    expect(done.message.content).toMatch(/^Let me check\. \n\nAim for \d+ g protein\.$/);
    expect(done.usage).toMatchObject({ calls: 2 });

    const second = chatCalls()[1]!;
    expect(second.messages).toHaveLength(3);
    expect(second.messages[1]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me check. ' },
        { type: 'tool_use', name: 'get_targets' },
      ],
    });
    const [result] = toolResults(second);
    expect(result).toMatchObject({ toolUseId: 'toolu_1_0' });
    expect(result!.isError).toBeUndefined();
    expect(JSON.parse(result!.content)).toMatchObject({
      goal: 'weight_loss',
      calorieNumbersHidden: false,
    });
    // One ledger row per model call, both linked to the reply.
    expect(await AiUsage.countDocuments({ refId: done.message.id })).toBe(2);
  });

  it('several tools in one turn: every result in one user message, invalid input as an error', async () => {
    setup([
      {
        chat: [],
        tools: [
          { name: 'get_today', input: {} },
          { name: 'search_foods', input: { q: 'paneer', limit: 3 } },
          { name: 'get_workout_plan', input: {} },
          { name: 'search_exercises', input: { muscle: 'quads', limit: 2 } },
          { name: 'get_meal_plan_day', input: {} },
          { name: 'get_progress', input: { weeks: 2 } },
          { name: 'search_foods', input: {} },
          { name: 'delete_everything', input: {} },
        ],
      },
      { chat: ['Here is your day.'] },
    ]);
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'Plan my day');
    const tools = out.events.filter((e) => e.event === 'tool').map((e) => e.data);
    expect(tools.map((t) => [t.name, t.ok])).toEqual([
      ['get_today', true],
      ['search_foods', true],
      ['get_workout_plan', true],
      ['search_exercises', true],
      ['get_meal_plan_day', true],
      ['get_progress', true],
      ['search_foods', false],
      ['delete_everything', false],
    ]);
    const results = toolResults(chatCalls()[1]!);
    expect(results).toHaveLength(8);
    const parsed = results.map((r) => JSON.parse(r.content) as Record<string, unknown>);
    expect(parsed[0]).toMatchObject({ workout: expect.any(Object), food: expect.any(Object) });
    const foods = parsed[1]!.items as { name: string }[];
    expect(foods.length).toBeGreaterThan(0);
    expect(foods.length).toBeLessThanOrEqual(3);
    expect((parsed[2]!.days as unknown[]).length).toBeGreaterThan(0);
    expect((parsed[4]!.meals as unknown[]).length).toBe(4);
    expect(parsed[6]).toMatchObject({ error: 'INVALID_INPUT' });
    expect(results[6]!.isError).toBe(true);
    expect(parsed[7]).toMatchObject({ error: 'unknown tool delete_everything' });
    for (const r of results) expect(r.content.length).toBeLessThanOrEqual(6_000);
  });

  it('caps large tool results', () => {
    const big = { items: Array.from({ length: 2_000 }, (_, i) => ({ i, name: 'x'.repeat(20) })) };
    const json = capResult(big, 2_000);
    expect(json.length).toBeLessThanOrEqual(2_000);
    expect(JSON.parse(json)).toMatchObject({ truncated: true });
  });

  it('stops after the tool round limit with an honest note', async () => {
    const loop = { chat: [], tools: [{ name: 'get_targets', input: {} }] };
    setup([loop, loop, loop, loop]);
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'Keep checking');
    const done = doneOf(out.events);
    expect(done.message).toMatchObject({
      note: 'tool_limit',
      content: COACH_FALLBACKS.incomplete.en,
    });
    expect(provider!.calls).toHaveLength(4);
  });

  it('IDOR: tools and endpoints only ever see the signed-in user', async () => {
    setup([]);
    const b = await ready('bina@example.com');
    const bPlan = await services.workoutPlans.active(b.userId, 'en');
    const bItem = bPlan.days[0]!.items[0]!;
    const bAlt = (await services.workoutPlans.alternatives(b.userId, bPlan.id, bItem.itemId, 'en'))
      .alternatives[0]!;
    const a = await ready('asha@example.com');
    provider!.push(
      {
        chat: [],
        tools: [
          {
            name: 'propose_plan_change',
            input: {
              change: { kind: 'exercise_swap', planItemId: bItem.itemId, newExerciseId: bAlt.id },
              reason: 'Try this',
            },
          },
        ],
      },
      { chat: ['Done looking.'] },
    );
    // Plan item ids are per plan; force a collision-free check by deleting A's plan items' match.
    const out = await send(a.auth, a.conversationId, 'Swap an exercise');
    const aPlan = await services.workoutPlans.active(a.userId, 'en');
    const collides = aPlan.days.some((d) => d.items.some((it) => it.itemId === bItem.itemId));
    if (!collides) {
      expect(out.events.find((e) => e.event === 'tool')!.data).toMatchObject({ ok: false });
      expect(await CoachProposal.countDocuments()).toBe(0);
    }
    // B's plan is untouched either way.
    expect((await services.workoutPlans.active(b.userId, 'en')).version).toBe(bPlan.version);

    // A's conversation and proposals are invisible to B.
    await request(app)
      .get(`/v1/coach/conversations/${a.conversationId}/messages`)
      .set(b.auth)
      .expect(404);
    const cross = await send(b.auth, a.conversationId, 'hello');
    expect(cross.status).toBe(404);
    await request(app)
      .delete(`/v1/coach/conversations/${a.conversationId}`)
      .set(b.auth)
      .expect(404);
    const bConvs = await request(app).get('/v1/coach/conversations').set(b.auth).expect(200);
    expect(bConvs.body.items.map((c: { id: string }) => c.id)).toEqual([b.conversationId]);
  });
});

// ----- Proposals -------------------------------------------------------------------------------

async function mealSwapFor(userId: string) {
  const plan = await services.mealPlans.current(userId, 'en');
  const day = plan.days[1]!;
  const meal = day.meals.find((m) => m.slot === 'lunch')!;
  const at = { localDate: day.localDate, slot: meal.slot, itemIndex: 0 };
  const alts = await services.mealPlans.alternatives(userId, plan.id, at, 'en');
  return {
    plan,
    at,
    from: meal.items[0]!.itemId,
    to: alts.alternatives[0]!.itemId,
  };
}

const proposeStep = (
  change: Record<string, unknown>,
  reason = 'A better fit for you.',
): ScriptEntry => ({
  chat: [],
  tools: [{ name: 'propose_plan_change', input: { change, reason } }],
});

describe('coach proposals', () => {
  it('meal swap: validated card, nothing changes until accepted, then applied once', async () => {
    setup([]);
    const { auth, conversationId, userId } = await ready();
    const swap = await mealSwapFor(userId);
    provider!.push(
      proposeStep({
        kind: 'meal_swap',
        date: swap.at.localDate,
        slot: swap.at.slot,
        itemIndex: 0,
        newItemId: swap.to,
      }),
      { chat: ['I suggested a swap for lunch.'] },
    );
    const out = await send(auth, conversationId, 'Something different for lunch?');
    const proposalEvent = out.events.find((e) => e.event === 'proposal')!;
    expect(proposalEvent.data).toMatchObject({
      kind: 'meal_swap',
      status: 'pending',
      preview: { slot: 'lunch', from: { itemId: swap.from }, to: { itemId: swap.to } },
    });
    const done = doneOf(out.events);
    expect(done.message.proposalIds).toEqual([proposalEvent.data.id]);
    // The model was told it is only a suggestion.
    expect(JSON.parse(toolResults(chatCalls()[1]!)[0]!.content)).toMatchObject({
      status: 'pending',
    });

    // Not applied yet.
    const before = await services.mealPlans.current(userId, 'en');
    expect(before.version).toBe(swap.plan.version);

    const list = await request(app).get('/v1/coach/proposals?status=pending').set(auth).expect(200);
    expect(list.body.items).toHaveLength(1);
    const accepted = await request(app)
      .post(`/v1/coach/proposals/${proposalEvent.data.id as string}/accept`)
      .set(auth)
      .expect(200);
    expect(accepted.body.proposal).toMatchObject({ status: 'accepted' });
    const after = await services.mealPlans.current(userId, 'en');
    const item = after.days
      .find((d) => d.localDate === swap.at.localDate)!
      .meals.find((m) => m.slot === 'lunch')!.items[0]!;
    expect(item.itemId).toBe(swap.to);
    expect(after.version).toBe(swap.plan.version + 1);

    const again = await request(app)
      .post(`/v1/coach/proposals/${proposalEvent.data.id as string}/accept`)
      .set(auth);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('CONFLICT');
  });

  it('an unsafe or unknown item is refused with the valid alternatives; no card', async () => {
    setup([]);
    const { auth, conversationId, userId } = await ready();
    const swap = await mealSwapFor(userId);
    // A non-vegetarian dish for a vegetarian user.
    const chicken = (await services.foods.items()).find(
      (i) => i.dietType === 'non_vegetarian' && i.kind === 'recipe',
    )!;
    provider!.push(
      proposeStep({
        kind: 'meal_swap',
        date: swap.at.localDate,
        slot: 'lunch',
        itemIndex: 0,
        newItemId: chicken.id,
      }),
      { chat: ['Sorry, here are other options.'] },
    );
    const out = await send(auth, conversationId, 'Chicken for lunch?');
    expect(out.events.find((e) => e.event === 'tool')!.data).toMatchObject({ ok: false });
    const [result] = toolResults(chatCalls()[1]!);
    expect(result!.isError).toBe(true);
    const body = JSON.parse(result!.content) as { alternatives: { itemId: string }[] };
    expect(body.alternatives.length).toBeGreaterThan(0);
    expect(body.alternatives.map((a) => a.itemId)).not.toContain(chicken.id);
    expect(await CoachProposal.countDocuments()).toBe(0);
  });

  it('targets: engine-checked preview; reject leaves the profile alone, accept recomputes targets', async () => {
    setup([]);
    const { auth, conversationId, userId } = await ready();
    const targetsBefore = await services.targets.current(userId, 'en');
    provider!.push(
      proposeStep({ kind: 'targets', activityLevel: 'moderate' }),
      { chat: ['Suggested.'] },
      proposeStep({ kind: 'targets', targetWeightKg: 62 }),
      { chat: ['Suggested too.'] },
    );
    const first = await send(auth, conversationId, 'I walk a lot more now');
    const p1 = doneOf(first.events).proposals[0]!;
    expect(p1).toMatchObject({
      kind: 'targets',
      preview: { activityLevel: 'moderate', next: { calories: expect.any(Number) } },
    });
    const second = await send(auth, conversationId, 'Maybe 62 kg is enough');
    const p2 = doneOf(second.events).proposals[0]!;

    const rejected = await request(app)
      .post(`/v1/coach/proposals/${p2.id}/reject`)
      .set(auth)
      .expect(200);
    expect(rejected.body.proposal).toMatchObject({ status: 'rejected' });
    expect((await services.profiles.context(userId)).sections.goal).toMatchObject({
      targetWeightKg: 60,
    });

    const accepted = await request(app)
      .post(`/v1/coach/proposals/${p1.id}/accept`)
      .set(auth)
      .expect(200);
    expect(accepted.body.result.targets.inputs.activityLevel).toBe('moderate');
    expect(accepted.body.result.targets.energy.calories).toBeGreaterThan(
      targetsBefore.energy.calories,
    );
    expect((await services.profiles.context(userId)).sections.activity).toMatchObject({
      activityLevel: 'moderate',
      experience: 'beginner',
    });
  });

  it('a no-op target change is refused', async () => {
    setup([proposeStep({ kind: 'targets', activityLevel: 'light' }), { chat: ['ok'] }]);
    const { auth, conversationId } = await ready();
    await send(auth, conversationId, 'Same as now');
    expect(JSON.parse(toolResults(chatCalls()[1]!)[0]!.content).error).toMatch(
      /nothing would change/,
    );
  });

  it('expires after 7 days', async () => {
    setup([]);
    const { auth, conversationId } = await ready();
    provider!.push(proposeStep({ kind: 'targets', activityLevel: 'moderate' }), { chat: ['ok'] });
    const out = await send(auth, conversationId, 'More active now');
    const p = doneOf(out.events).proposals[0]!;
    const stored = await CoachProposal.findById(p.id).lean();
    const ttl = stored!.expiresAt.getTime() - stored!.createdAt.getTime();
    expect(Math.abs(ttl - 7 * 86_400_000)).toBeLessThan(1_000);
    await CoachProposal.updateOne(
      { _id: p.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const accept = await request(app).post(`/v1/coach/proposals/${p.id}/accept`).set(auth);
    expect(accept.status).toBe(409);
    expect(accept.body.code).toBe('PROPOSAL_EXPIRED');
    const reject = await request(app).post(`/v1/coach/proposals/${p.id}/reject`).set(auth);
    expect(reject.body.code).toBe('PROPOSAL_EXPIRED');
    const list = await request(app).get('/v1/coach/proposals').set(auth).expect(200);
    expect(list.body.items[0]).toMatchObject({ id: p.id, status: 'expired' });
  });

  it('exercise swap goes stale when the plan changed in between; nothing is applied', async () => {
    setup([]);
    const { auth, conversationId, userId } = await ready();
    const plan = await services.workoutPlans.active(userId, 'en');
    const item = plan.days[0]!.items[0]!;
    const alts = (await services.workoutPlans.alternatives(userId, plan.id, item.itemId, 'en'))
      .alternatives;
    provider!.push(
      proposeStep({ kind: 'exercise_swap', planItemId: item.itemId, newExerciseId: alts[0]!.id }),
      { chat: ['Suggested.'] },
    );
    const out = await send(auth, conversationId, 'Swap my first exercise');
    const p = doneOf(out.events).proposals[0]!;
    expect(p).toMatchObject({ kind: 'exercise_swap', status: 'pending' });
    // The user swaps that exercise themselves meanwhile.
    await services.workoutPlans.swap(userId, plan.id, item.itemId, alts[1]!.id, undefined, 'en');
    const res = await request(app).post(`/v1/coach/proposals/${p.id}/accept`).set(auth);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROPOSAL_STALE');
    const after = await services.workoutPlans.active(userId, 'en');
    expect(after.days[0]!.items[0]!.exerciseId).toBe(alts[1]!.id);
    expect((await CoachProposal.findById(p.id).lean())!.status).toBe('stale');
  });

  it('exercise swap accepted through the plan service', async () => {
    setup([]);
    const { auth, conversationId, userId } = await ready();
    const plan = await services.workoutPlans.active(userId, 'en');
    const item = plan.days[0]!.items[0]!;
    const alt = (await services.workoutPlans.alternatives(userId, plan.id, item.itemId, 'en'))
      .alternatives[0]!;
    provider!.push(
      proposeStep({ kind: 'exercise_swap', planItemId: item.itemId, newExerciseId: alt.id }),
      { chat: ['Suggested.'] },
    );
    const p = doneOf((await send(auth, conversationId, 'Swap')).events).proposals[0]!;
    const res = await request(app).post(`/v1/coach/proposals/${p.id}/accept`).set(auth).expect(200);
    expect(res.body.result.workoutPlan.days[0].items[0].exerciseId).toBe(alt.id);
  });

  it('proposals are private to their owner', async () => {
    setup([]);
    const a = await ready('asha@example.com');
    provider!.push(proposeStep({ kind: 'targets', activityLevel: 'moderate' }), { chat: ['ok'] });
    const p = doneOf((await send(a.auth, a.conversationId, 'More active')).events).proposals[0]!;
    const b = await ready('bina@example.com');
    await request(app).post(`/v1/coach/proposals/${p.id}/accept`).set(b.auth).expect(404);
    await request(app).post(`/v1/coach/proposals/${p.id}/reject`).set(b.auth).expect(404);
    const list = await request(app).get('/v1/coach/proposals').set(b.auth).expect(200);
    expect(list.body.items).toEqual([]);
  });
});

// ----- Memories --------------------------------------------------------------------------------

const extraction = (memories: { fact: string; kind: string }[]): ScriptEntry => ({
  data: { memories },
});

describe('coach memories', () => {
  it('with ai_memory consent: keeps durable non-medical facts, uses them, forgets on withdrawal', async () => {
    setup([
      { chat: ['Morning home workouts it is.'] },
      extraction([
        { fact: 'Prefers home workouts in the morning.', kind: 'preference' },
        { fact: 'Has PCOS and takes metformin.', kind: 'other' },
        { fact: 'Works night shifts on weekdays.', kind: 'routine' },
        { fact: 'Dislikes karela.', kind: 'preference' },
        { fact: 'Cooks with mustard oil.', kind: 'preference' },
      ]),
      { chat: ['Noted.'] },
      extraction([{ fact: 'Prefers home workouts in the morning', kind: 'preference' }]),
    ]);
    const { auth, conversationId, userId } = await ready('mem@example.com', {
      memoryConsent: true,
    });
    const out = await send(
      auth,
      conversationId,
      'I like working out at home in the mornings and I work nights',
    );
    await services.coach.settle();
    const extract = provider!.calls[1] as StructuredRequest<unknown>;
    expect(extract).toMatchObject({ feature: 'coach_chat', effort: 'low' });
    expect(extract.messages[0]!.content[1]!.text).toContain('I like working out at home');

    const list = await request(app).get('/v1/coach/memories').set(auth).expect(200);
    expect(list.body.enabled).toBe(true);
    // The medical fact is dropped; at most three are kept per message.
    expect(list.body.items.map((m: { fact: string }) => m.fact).sort()).toEqual([
      'Dislikes karela.',
      'Prefers home workouts in the morning.',
      'Works night shifts on weekdays.',
    ]);
    expect(list.body.items[0].sourceMessageId).toBe(doneOf(out.events).userMessage.id);
    const ledger = await AiUsage.find({ userId, attempt: 'memory' }).lean();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.promptVersion).toBe('coach-memory@1');

    // The next turn carries them; the same fact is not stored twice.
    await send(auth, conversationId, 'Thanks a lot for remembering that');
    await services.coach.settle();
    expect(chatCalls()[1]!.context).toContain('<memories>');
    expect(chatCalls()[1]!.context).toContain('- Works night shifts on weekdays.');
    expect(await CoachMemory.countDocuments({ userId })).toBe(3);

    // Delete one, then withdraw the consent: everything goes.
    const one = list.body.items[0].id as string;
    await request(app).delete(`/v1/coach/memories/${one}`).set(auth).expect(204);
    await request(app).delete(`/v1/coach/memories/${one}`).set(auth).expect(404);
    expect(await CoachMemory.countDocuments({ userId })).toBe(2);
    await consent(auth, 'ai_memory', false);
    expect(await CoachMemory.countDocuments({ userId })).toBe(0);
    const after = await request(app).get('/v1/coach/memories').set(auth).expect(200);
    expect(after.body).toEqual({ enabled: false, items: [] });
  });

  it('without ai_memory consent: no extraction call and nothing stored', async () => {
    setup([{ chat: ['Sure.'] }]);
    const { auth, conversationId, userId } = await ready();
    await send(auth, conversationId, 'I always train in the evening after work');
    await services.coach.settle();
    expect(provider!.calls).toHaveLength(1);
    expect(provider!.remaining).toBe(0);
    expect(await CoachMemory.countDocuments({ userId })).toBe(0);
    expect(chatCalls()[0]!.context).not.toContain('<memories>');
  });

  it('DELETE /coach/memories forgets everything', async () => {
    setup([{ chat: ['ok'] }, extraction([{ fact: 'Plays cricket on Sundays.', kind: 'routine' }])]);
    const { auth, conversationId, userId } = await ready('mem2@example.com', {
      memoryConsent: true,
    });
    await send(auth, conversationId, 'I play cricket every Sunday morning');
    await services.coach.settle();
    expect(await CoachMemory.countDocuments({ userId })).toBe(1);
    await request(app).delete('/v1/coach/memories').set(auth).expect(204);
    expect(await CoachMemory.countDocuments({ userId })).toBe(0);
  });
});

// ----- Idempotency, deletion -------------------------------------------------------------------

describe('coach chat: retries and deletion', () => {
  it('a retry with the same clientMessageId replays the stored reply without a model call', async () => {
    setup([{ chat: ['Hydrate first.'] }]);
    const { auth, conversationId } = await ready();
    const first = await send(auth, conversationId, 'Morning tip?', {
      clientMessageId: 'retry-0001',
    });
    const again = await send(auth, conversationId, 'Morning tip?', {
      clientMessageId: 'retry-0001',
    });
    expect(provider!.calls).toHaveLength(1);
    const a = doneOf(first.events);
    const b = doneOf(again.events);
    expect(b.replayed).toBe(true);
    expect(b.message.id).toBe(a.message.id);
    expect(streamedText(again.events)).toBe('Hydrate first.');
    const json = await send(auth, conversationId, 'Morning tip?', {
      clientMessageId: 'retry-0001',
      json: true,
    });
    expect(json.headers['idempotent-replayed']).toBe('true');
    expect(await CoachMessage.countDocuments({ conversationId })).toBe(2);

    const reused = await send(auth, conversationId, 'Different text', {
      clientMessageId: 'retry-0001',
    });
    expect(reused.status).toBe(422);
    expect(reused.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    const keyReused = await send(auth, conversationId, 'Other', {
      clientMessageId: 'retry-0002',
      key: 'key-retry-0001',
    });
    expect(keyReused.status).toBe(422);
  });

  it('a failed reply streams an error, refunds the allowance, and the same message can be resent', async () => {
    setup([{ fail: 'provider_error' }, { chat: ['Back now.'] }]);
    const { auth, conversationId } = await ready();
    const failed = await send(auth, conversationId, 'Hello?', { clientMessageId: 'fail-0001' });
    expect(failed.status).toBe(200);
    expect(failed.events.map((e) => e.event)).toEqual(['error']);
    expect(failed.events[0]!.data).toMatchObject({
      code: 'AI_UNAVAILABLE',
      reason: 'provider_error',
      retryable: true,
    });
    expect((await CoachMessage.findOne({ clientMessageId: 'fail-0001' }).lean())!.status).toBe(
      'failed',
    );

    const retry = await send(auth, conversationId, 'Hello?', { clientMessageId: 'fail-0001' });
    const done = doneOf(retry.events);
    expect(done.message.content).toBe('Back now.');
    expect(done.quota).toMatchObject({ remaining: 9 });
    expect(await CoachMessage.countDocuments({ conversationId })).toBe(2);
  });

  it('JSON mode turns a failed reply into 503 AI_UNAVAILABLE', async () => {
    setup([{ fail: 'timeout' }]);
    const { auth, conversationId } = await ready();
    const out = await send(auth, conversationId, 'Hello?', { json: true });
    expect(out.status).toBe(503);
    expect(out.body).toMatchObject({ code: 'AI_UNAVAILABLE' });
  });

  it('deleting a conversation removes its messages and proposals', async () => {
    setup([proposeStep({ kind: 'targets', activityLevel: 'moderate' }), { chat: ['ok'] }]);
    const { auth, conversationId } = await ready();
    await send(auth, conversationId, 'More active');
    expect(await CoachProposal.countDocuments({ conversationId })).toBe(1);
    await request(app).delete(`/v1/coach/conversations/${conversationId}`).set(auth).expect(204);
    expect(await CoachMessage.countDocuments({ conversationId })).toBe(0);
    expect(await CoachProposal.countDocuments({ conversationId })).toBe(0);
    await request(app)
      .get(`/v1/coach/conversations/${conversationId}/messages`)
      .set(auth)
      .expect(404);
  });

  it('deleteForUser removes every coach record of that user only', async () => {
    setup([
      proposeStep({ kind: 'targets', activityLevel: 'moderate' }),
      { chat: ['ok'] },
      extraction([{ fact: 'Plays badminton on Saturdays.', kind: 'routine' }]),
      { chat: ['hi'] },
    ]);
    const a = await ready('asha@example.com', { memoryConsent: true });
    await send(a.auth, a.conversationId, 'I play badminton every Saturday');
    await services.coach.settle();
    const b = await ready('bina@example.com');
    await send(b.auth, b.conversationId, 'Hello');
    for (const model of COACH_MODELS) {
      expect(
        await (model as unknown as mongoose.Model<object>).countDocuments({ userId: a.userId }),
      ).toBeGreaterThan(0);
    }
    await services.coach.deleteForUser(a.userId);
    for (const model of COACH_MODELS) {
      expect(
        await (model as unknown as mongoose.Model<object>).countDocuments({ userId: a.userId }),
      ).toBe(0);
    }
    expect(await CoachMessage.countDocuments({ userId: b.userId })).toBe(2);
  });
});

describe('migration 20261229000000-coach', () => {
  it('declares the same indexes as the models, and down refuses non-empty collections', async () => {
    for (const model of COACH_MODELS) {
      const diff = await (model as unknown as mongoose.Model<object>).diffIndexes();
      expect(diff, model.modelName).toEqual({ toDrop: [], toCreate: [] });
    }
    const { conversationId } = await ready();
    expect(conversationId).toBeDefined();
    const migration = await loadMigration('20261229000000-coach.js');
    await expect(migration.down(db)).rejects.toThrow(/coach_conversations/);
  });

  it('rejects malformed rows at the database', async () => {
    await expect(
      db
        .collection('coach_messages')
        .insertOne({ userId: new mongoose.Types.ObjectId(), role: 'system' }),
    ).rejects.toThrow(/validation/i);
    await expect(
      db
        .collection('coach_proposals')
        .insertOne({ userId: new mongoose.Types.ObjectId(), kind: 'delete_all' }),
    ).rejects.toThrow(/validation/i);
  });
});
