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
import { mondayOf } from '../../src/engine/progress/streaks.js';
import { e1rm } from '../../src/engine/workout/progression.js';
import { addDays, dayNumber, localDateIn, weekdayOf } from '../../src/engine/workout/session.js';
import { Consent } from '../../src/modules/consents/consent.model.js';
import { HealthProfile } from '../../src/modules/health/health-profile.model.js';
import { FoodLogEntry, WaterEntry } from '../../src/modules/nutrition/food-log.model.js';
import { Food, Recipe } from '../../src/modules/nutrition/food.model.js';
import { MealPlan } from '../../src/modules/nutrition/meal-plan.model.js';
import { importNutrition } from '../../src/modules/nutrition/nutrition-import.js';
import { importAchievements } from '../../src/modules/progress/achievement-import.js';
import {
  Notification,
  NotificationPreferences,
  PushToken,
} from '../../src/modules/progress/notification.models.js';
import {
  Achievement,
  BodyMetric,
  SleepLog,
  StepLog,
  UserAchievement,
  WeeklyReport,
} from '../../src/modules/progress/progress.models.js';
import type { PushMessage, PushSender, PushTicket } from '../../src/modules/progress/push.js';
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
  '20261230000000-progress.js',
];

const PROGRESS_MODELS = [
  BodyMetric,
  SleepLog,
  StepLog,
  Achievement,
  UserAchievement,
  WeeklyReport,
  PushToken,
  NotificationPreferences,
  Notification,
] as unknown as mongoose.Model<object>[];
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
  BodyMetric,
  SleepLog,
  StepLog,
  UserAchievement,
  WeeklyReport,
  PushToken,
  NotificationPreferences,
  Notification,
] as unknown as mongoose.Model<object>[];

const RAW_ACHIEVEMENTS: unknown = JSON.parse(readFileSync('content/achievements.json', 'utf8'));

/** Records every push instead of sending it; tokens in `gone` answer DeviceNotRegistered. */
class FakePush implements PushSender {
  readonly sent: PushMessage[] = [];
  readonly gone = new Set<string>();
  send(messages: readonly PushMessage[]): Promise<PushTicket[]> {
    this.sent.push(...messages);
    return Promise.resolve(
      messages.map((m, i) =>
        this.gone.has(m.to)
          ? { status: 'error' as const, message: 'gone', details: { error: 'DeviceNotRegistered' } }
          : { status: 'ok' as const, id: `t${this.sent.length}-${i}` },
      ),
    );
  }
}

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let push: FakePush;
let env: ReturnType<typeof testServicesEnv>;

/** New services (same keys, so tokens stay valid) with an optional pinned clock. */
function rebuild(clock?: () => Date) {
  push = new FakePush();
  services = buildServices(env, silentLogger, testAdapters({ push, ...(clock ? { clock } : {}) }));
  app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_progress_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  await importExercises(Exercise, JSON.parse(readFileSync('content/exercises.json', 'utf8')), {
    reviewedBy: 'test',
  });
  await importNutrition(
    { foods: Food, recipes: Recipe },
    JSON.parse(readFileSync('content/foods.json', 'utf8')),
    JSON.parse(readFileSync('content/recipes.json', 'utf8')),
    { reviewedBy: 'test' },
  );
  await importAchievements(Achievement, RAW_ACHIEVEMENTS);
}, 180_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of USER_MODELS) await model.deleteMany({});
  env = testServicesEnv();
  rebuild();
});

const STEPS = {
  basics: { displayName: 'Asha', sexForCalc: 'female' },
  body: { heightCm: 162, currentWeightKg: 68 },
  goal: { goal: 'weight_loss', targetWeightKg: 60 },
  activity: { activityLevel: 'light', experience: 'beginner' },
  workout: {
    location: 'home',
    daysPerWeek: 3,
    sessionMinutes: 30,
    equipment: ['dumbbells', 'yoga_mat'],
  },
  diet: { type: 'vegetarian', mealsPerDay: 4, budget: 'medium' },
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function signUp(email = 'asha@example.com', timezone = 'Asia/Kolkata') {
  const res = await request(app).post('/v1/auth/register').send({
    email,
    password: 'correct horse battery',
    dob: ADULT_DOB,
    consents: CURRENT_CONSENTS,
    timezone,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { auth: bearer(res.body.accessToken as string), userId: res.body.user.id as string };
}

async function ready(email?: string, timezone?: string) {
  const user = await signUp(email, timezone);
  for (const [step, data] of Object.entries(STEPS)) {
    const res = await request(app).patch(`/v1/onboarding/steps/${step}`).set(user.auth).send(data);
    expect(res.status, `${step}: ${JSON.stringify(res.body)}`).toBe(200);
  }
  await request(app).post('/v1/onboarding/complete').set(user.auth).expect(200);
  return user;
}

const IST = 'Asia/Kolkata';
const NY = 'America/New_York';
const todayIn = (tz: string) => localDateIn(tz, new Date());
/** An instant at local time `hhmm` on `localDate` in IST (UTC+05:30, no DST). */
const istAt = (localDate: string, hhmm: string) => new Date(`${localDate}T${hhmm}:00+05:30`);

const progressSync = (auth: Record<string, string>, body: object, key = ulid()) =>
  request(app).post('/v1/progress/sync').set(auth).set('Idempotency-Key', key).send(body);
const nutritionSync = (auth: Record<string, string>, body: object) =>
  request(app).post('/v1/nutrition/sync').set(auth).set('Idempotency-Key', ulid()).send(body);
const workoutSync = (auth: Record<string, string>, sessions: object[]) =>
  request(app)
    .post('/v1/workout-sessions/sync')
    .set(auth)
    .set('Idempotency-Key', ulid())
    .send({ sessions });

const weighIn = (weightKg: number, measuredAt: Date, over: object = {}) => ({
  clientId: ulid(),
  measuredAt: measuredAt.toISOString(),
  weightKg,
  source: 'manual',
  clientUpdatedAt: measuredAt.toISOString(),
  ...over,
});

/** Quick-add food whose energy matches its macros (Atwater), logged at `at`. */
const quickFood = (at: Date, proteinG: number, carbsG: number, fatG: number) => ({
  clientId: ulid(),
  slot: 'lunch',
  kind: 'custom',
  customName: 'Thali',
  quantity: 1,
  nutrients: { kcal: proteinG * 4 + carbsG * 4 + fatG * 9, proteinG, carbsG, fatG },
  source: 'quick_add',
  loggedAt: at.toISOString(),
  clientUpdatedAt: at.toISOString(),
});

const water = (at: Date, ml: number) => ({
  clientId: ulid(),
  ml,
  loggedAt: at.toISOString(),
  clientUpdatedAt: at.toISOString(),
});

const exerciseId = async (slug: string) =>
  (await Exercise.findOne({ slug }).lean())!._id.toHexString();

const session = (exId: string, startedAt: Date, sets: { weightKg: number; reps: number }[]) => ({
  clientId: ulid(),
  startedAt: startedAt.toISOString(),
  endedAt: new Date(startedAt.getTime() + 40 * 60_000).toISOString(),
  status: 'completed',
  exercises: [
    {
      exerciseId: exId,
      sets: sets.map((s, i) => ({ clientSetId: `s${i}`, setType: 'working', ...s })),
    },
  ],
  clientUpdatedAt: new Date(startedAt.getTime() + 40 * 60_000).toISOString(),
});

async function enable(auth: Record<string, string>, categories: object, token?: string) {
  const res = await request(app)
    .patch('/v1/notifications/preferences')
    .set(auth)
    .send({ categories });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  if (token)
    await request(app)
      .post('/v1/notifications/push-tokens')
      .set(auth)
      .send({ token, platform: 'android' })
      .expect(201);
}

const TOKEN_A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const TOKEN_B = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

// --------------------------------------------------------------------------------------------

describe('migration 20261230000000-progress and badge content', () => {
  it('declares the same indexes as the models, and down refuses user data', async () => {
    for (const model of PROGRESS_MODELS) {
      const diff = await model.diffIndexes();
      expect(diff, model.modelName).toEqual({ toDrop: [], toCreate: [] });
    }
    const { auth } = await ready();
    await progressSync(auth, { bodyMetrics: [weighIn(67, new Date())] }).expect(200);
    const migration = await loadMigration('20261230000000-progress.js');
    await expect(migration.down(db)).rejects.toThrow(/body_metrics/);
  });

  it('imports badges idempotently and rejects bad content', async () => {
    const again = await importAchievements(Achievement, RAW_ACHIEVEMENTS);
    expect(again).toEqual({ created: 0, updated: 0, unchanged: 23, deactivated: 0, conflicts: [] });
    const docs = await Achievement.find({ active: true }).lean();
    expect(docs).toHaveLength(23);
    expect(docs.every((d) => d.title.hi && d.description.hi)).toBe(true);
    await expect(
      importAchievements(Achievement, [{ code: 'Bad Code', metric: 'nope' }]),
    ).rejects.toThrow(/invalid/);
  });
});

describe('sync: body metrics, sleep and steps', () => {
  it('is idempotent per Idempotency-Key and per clientId, with stale and rejected entries', async () => {
    const { auth } = await ready();
    const now = new Date();
    const metric = weighIn(67.5, now, { waistCm: 80, note: '  after breakfast  ' });
    const night = {
      clientId: ulid(),
      hours: 7,
      quality: 4,
      bedAt: new Date(now.getTime() - 8 * 3_600_000).toISOString(),
      wakeAt: now.toISOString(),
      source: 'manual',
      clientUpdatedAt: now.toISOString(),
    };
    const steps = {
      localDate: todayIn(IST),
      source: 'manual',
      count: 4200,
      clientUpdatedAt: now.toISOString(),
    };
    const key = ulid();
    const first = await progressSync(
      auth,
      { bodyMetrics: [metric], sleep: [night], steps: [steps] },
      key,
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.bodyResults[0]).toMatchObject({ status: 'created', errors: [] });
    expect(first.body.bodyResults[0].entry).toMatchObject({
      weightKg: 67.5,
      waistCm: 80,
      note: 'after breakfast',
    });
    expect(first.body.sleepResults[0]).toMatchObject({ status: 'created' });
    expect(first.body.sleepResults[0].entry.localDate).toBe(todayIn(IST));
    expect(first.body.stepResults[0]).toEqual({
      key: `${todayIn(IST)}:manual`,
      status: 'created',
      errors: [],
    });
    expect(first.body.profileWeightKg).toBe(67.5);

    // Same key: the stored response is replayed.
    const replay = await progressSync(
      auth,
      { bodyMetrics: [metric], sleep: [night], steps: [steps] },
      key,
    );
    expect(replay.body).toEqual(first.body);
    // New key, same content: unchanged. Older device edit: stale.
    const again = await progressSync(auth, {
      bodyMetrics: [metric],
      sleep: [night],
      steps: [steps],
    });
    expect(again.body.bodyResults[0].status).toBe('unchanged');
    expect(again.body.sleepResults[0].status).toBe('unchanged');
    expect(again.body.stepResults[0].status).toBe('unchanged');
    const older = new Date(now.getTime() - 60_000).toISOString();
    const stale = await progressSync(auth, {
      bodyMetrics: [{ ...metric, weightKg: 90, clientUpdatedAt: older }],
      steps: [{ ...steps, count: 1, clientUpdatedAt: older }],
    });
    expect(stale.body.bodyResults[0].status).toBe('stale');
    expect(stale.body.stepResults[0].status).toBe('stale');
    expect(await BodyMetric.countDocuments()).toBe(1);

    const bad = await progressSync(auth, {
      bodyMetrics: [
        weighIn(20, now),
        {
          clientId: ulid(),
          measuredAt: now.toISOString(),
          source: 'manual',
          clientUpdatedAt: now.toISOString(),
        },
        weighIn(70, new Date(now.getTime() + 3 * 86_400_000)),
      ],
      sleep: [{ ...night, clientId: ulid(), hours: 9 }],
      steps: [
        { ...steps, count: 100_001 },
        { ...steps, localDate: addDays(todayIn(IST), 3) },
      ],
    });
    expect(bad.status).toBe(200);
    expect(bad.body.bodyResults.map((r: { status: string }) => r.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(bad.body.bodyResults[0].errors[0]).toEqual({
      path: 'weightKg',
      message: 'must be between 30 and 300',
    });
    expect(bad.body.sleepResults[0].errors[0].path).toBe('hours'); // 9 h asleep in 8 h in bed
    expect(bad.body.stepResults.map((r: { status: string }) => r.status)).toEqual([
      'rejected',
      'rejected',
    ]);

    const shape = await progressSync(auth, {});
    expect(shape.status).toBe(400);
    expect(
      (
        await request(app)
          .post('/v1/progress/sync')
          .set(auth)
          .send({ steps: [steps] })
      ).status,
    ).toBe(400);
  });

  it('keeps tombstones, lists by range and deletes by id (owner only)', async () => {
    const { auth } = await ready();
    const other = await ready('ravi@example.com');
    const now = new Date();
    const a = weighIn(67, new Date(now.getTime() - 3 * 86_400_000));
    const b = weighIn(66.5, now);
    const res = await progressSync(auth, { bodyMetrics: [a, b] });
    const idB = res.body.bodyResults[1].id as string;
    // Offline delete of a.
    const del = await progressSync(auth, {
      bodyMetrics: [
        { ...a, deleted: true, clientUpdatedAt: new Date(now.getTime() + 1000).toISOString() },
      ],
    });
    expect(del.body.bodyResults[0].status).toBe('updated');
    const list = await request(app).get('/v1/progress/body-metrics').set(auth);
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: { weightKg: number }) => i.weightKg)).toEqual([66.5]);
    expect(list.body.latestWeight.weightKg).toBe(66.5);
    expect(await BodyMetric.countDocuments({ deleted: true })).toBe(1);

    // Another user can neither see nor delete it.
    expect(
      (await request(app).get('/v1/progress/body-metrics').set(other.auth)).body.items,
    ).toEqual([]);
    expect(
      (await request(app).delete(`/v1/progress/body-metrics/${idB}`).set(other.auth)).status,
    ).toBe(404);
    expect((await request(app).delete(`/v1/progress/body-metrics/${idB}`).set(auth)).status).toBe(
      204,
    );
    expect((await request(app).delete(`/v1/progress/body-metrics/${idB}`).set(auth)).status).toBe(
      404,
    );
    expect((await request(app).delete('/v1/progress/body-metrics/nope').set(auth)).status).toBe(
      400,
    );

    const far = await request(app)
      .get('/v1/progress/body-metrics')
      .query({ from: '2024-01-01', to: '2026-12-31' })
      .set(auth);
    expect(far.status).toBe(400);
    expect((await request(app).get('/v1/progress/body-metrics')).status).toBe(401);
  });

  it('a new latest weigh-in updates the profile and recomputes targets; back-dated ones do not', async () => {
    const { auth, userId } = await ready();
    const uid = new mongoose.Types.ObjectId(userId);
    const before = await TargetsRecord.findOne({ userId: uid }).sort({ effectiveFrom: -1 }).lean();
    expect(before!.inputs.weightKg).toBe(68);

    const now = new Date();
    const res = await progressSync(auth, { bodyMetrics: [weighIn(66, now)] });
    expect(res.body.profileWeightKg).toBe(66);
    const profile = await Profile.findOne({ userId: uid }).lean<{
      body: { currentWeightKg: number; heightCm: number };
    }>();
    expect(profile!.body).toMatchObject({ currentWeightKg: 66, heightCm: 162 });
    const current = await request(app).get('/v1/targets/current').set(auth);
    expect(current.status).toBe(200);
    const after = await TargetsRecord.findOne({ userId: uid }).sort({ effectiveFrom: -1 }).lean();
    expect(after!.inputs.weightKg).toBe(66);
    expect(after!._id.equals(before!._id)).toBe(false);

    // A weigh-in from ten days ago is history, not the current weight.
    const old = await progressSync(auth, {
      bodyMetrics: [weighIn(70, new Date(now.getTime() - 10 * 86_400_000))],
    });
    expect(old.body.profileWeightKg).toBe(66);
    // Waist-only measurements don't touch the weight.
    const waist = await progressSync(auth, {
      bodyMetrics: [
        {
          clientId: ulid(),
          measuredAt: now.toISOString(),
          waistCm: 79,
          source: 'manual',
          clientUpdatedAt: now.toISOString(),
        },
      ],
    });
    expect(waist.body.profileWeightKg).toBeNull();
    // Deleting the latest falls back to the previous weigh-in.
    const latestId = res.body.bodyResults[0].id as string;
    await request(app).delete(`/v1/progress/body-metrics/${latestId}`).set(auth).expect(204);
    const reverted = await Profile.findOne({ userId: uid }).lean<{
      body: { currentWeightKg: number };
    }>();
    expect(reverted!.body.currentWeightKg).toBe(70);
  });

  it('steps: one value per day and source; Health Connect wins for display', async () => {
    const { auth } = await ready();
    const day = todayIn(IST);
    const at = new Date().toISOString();
    await progressSync(auth, {
      steps: [
        { localDate: day, source: 'manual', count: 5000, clientUpdatedAt: at },
        { localDate: day, source: 'health_connect', count: 8000, clientUpdatedAt: at },
        { localDate: addDays(day, -1), source: 'manual', count: 3000, clientUpdatedAt: at },
      ],
    }).expect(200);
    const later = new Date(Date.now() + 1000).toISOString();
    const upd = await progressSync(auth, {
      steps: [{ localDate: day, source: 'manual', count: 5500, clientUpdatedAt: later }],
    });
    expect(upd.body.stepResults[0].status).toBe('updated');
    const list = await request(app).get('/v1/progress/steps').set(auth);
    expect(list.body.days).toEqual([
      { localDate: addDays(day, -1), count: 3000, source: 'manual' },
      { localDate: day, count: 8000, source: 'health_connect' },
    ]);
    expect(await StepLog.countDocuments()).toBe(3);
    const sleep = await request(app).get('/v1/progress/sleep').set(auth);
    expect(sleep.body.items).toEqual([]);
  });
});

describe('streaks (time zones)', () => {
  it('the same instants count towards different local days in IST and New York', async () => {
    const base = todayIn('UTC');
    const t = (days: number, hh: string) => new Date(`${addDays(base, days)}T${hh}:00Z`);
    // 20:00 UTC = 01:30 next day in IST, 15:00 the same day in New York (EST, UTC−5).
    const instants = [t(-6, '20:00'), t(-4, '20:00'), t(-3, '20:00')];
    rebuild(() => t(-2, '06:00')); // 11:30 IST and 01:00 New York, both on base−2.
    const india = await ready('asha@example.com', IST);
    const us = await ready('sam@example.com', NY);
    for (const u of [india, us]) {
      const res = await nutritionSync(u.auth, {
        foodEntries: instants.map((at) => quickFood(at, 30, 50, 10)),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const ist = (await request(app).get('/v1/progress/streaks').set(india.auth)).body;
    const ny = (await request(app).get('/v1/progress/streaks').set(us.auth)).body;
    // IST: base−5, base−3, base−2 → current 2 (ends today).
    expect(ist.logging).toEqual({ current: 2, longest: 2, lastLocalDate: addDays(base, -2) });
    // New York: base−6, base−4, base−3 → current 2 (ends yesterday, still alive).
    expect(ny.logging).toEqual({ current: 2, longest: 2, lastLocalDate: addDays(base, -3) });

    // A day later the New York streak has a gap; the IST one survives until tomorrow.
    rebuild(() => t(-1, '06:00'));
    expect(
      (await request(app).get('/v1/progress/streaks').set(india.auth)).body.logging.current,
    ).toBe(2);
    expect((await request(app).get('/v1/progress/streaks').set(us.auth)).body.logging.current).toBe(
      0,
    );
  });

  it('water streak counts days at or above the target; workout streak follows the plan', async () => {
    const { auth } = await ready();
    const today = todayIn(IST);
    const target = (await request(app).get('/v1/nutrition/day').set(auth)).body.water
      .targetMl as number;
    expect(target).toBeGreaterThan(0);
    await nutritionSync(auth, {
      waterEntries: [
        water(istAt(addDays(today, -2), '10:00'), target),
        water(istAt(addDays(today, -1), '10:00'), target - 100),
        water(istAt(today, '00:30'), target),
      ],
    }).expect(200);
    const s = (await request(app).get('/v1/progress/streaks').set(auth)).body;
    expect(s.water).toEqual({ current: 1, longest: 1, lastLocalDate: today });
    expect(s.workout).toMatchObject({ current: 0, longest: 0, freezesUsedThisWeek: 0 });
  });
});

describe('badges', () => {
  it('awards each badge once, after any sync, and puts it in the inbox', async () => {
    const { auth, userId } = await ready();
    const squat = await exerciseId('goblet-squat');
    const res = await workoutSync(auth, [
      session(squat, new Date(Date.now() - 3_600_000), [{ weightKg: 20, reps: 10 }]),
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const earned = await UserAchievement.find({ userId }).lean();
    expect(earned.map((e) => e.code)).toEqual(['first_workout']);

    // Concurrent evaluations don't duplicate anything.
    await Promise.all([1, 2, 3].map(() => services.progress.evaluateAchievements(userId)));
    expect(await UserAchievement.countDocuments({ userId })).toBe(1);

    const first = await progressSync(auth, { bodyMetrics: [weighIn(67, new Date())] });
    expect(first.body.newBadges).toEqual(['first_weigh_in']);
    const again = await progressSync(auth, { bodyMetrics: [weighIn(66.8, new Date())] });
    expect(again.body.newBadges).toEqual([]);

    const badges = await request(app)
      .get('/v1/progress/badges')
      .set(auth)
      .set('Accept-Language', 'hi');
    expect(badges.body).toMatchObject({ earnedCount: 2, total: 23 });
    const w10 = badges.body.items.find((b: { code: string }) => b.code === 'workouts_10');
    expect(w10).toMatchObject({
      earned: false,
      current: 1,
      threshold: 10,
      progress: 0.1,
      title: '10 वर्कआउट',
    });

    const inbox = await request(app).get('/v1/notifications').set(auth);
    expect(inbox.body.items.map((n: { code: string }) => n.code)).toEqual([
      'achievement_earned',
      'achievement_earned',
    ]);
    expect(inbox.body.items[1].title).toBe('New badge: First workout');
    expect(inbox.body.unreadCount).toBe(2);
    expect(push.sent).toEqual([]); // push is opt-in
  });
});

describe('summary, CSV and PDF', () => {
  it('week summary numbers match the hand calculation', async () => {
    const { auth } = await ready();
    const week = addDays(mondayOf(todayIn(IST)), -7);
    // Weigh-ins two weeks apart in the trend window: 70 → 69.3 → 68.6 (−0.7 kg/week).
    await progressSync(auth, {
      bodyMetrics: [
        weighIn(70, istAt(addDays(week, -14), '07:00')),
        weighIn(69.3, istAt(addDays(week, -7), '07:00')),
        weighIn(68.6, istAt(week, '07:00')),
      ],
      sleep: [
        {
          clientId: ulid(),
          localDate: week,
          hours: 6,
          quality: 3,
          source: 'manual',
          clientUpdatedAt: new Date().toISOString(),
        },
        {
          clientId: ulid(),
          localDate: addDays(week, 1),
          hours: 7,
          quality: 5,
          source: 'manual',
          clientUpdatedAt: new Date().toISOString(),
        },
      ],
      steps: [
        {
          localDate: week,
          source: 'manual',
          count: 4000,
          clientUpdatedAt: new Date().toISOString(),
        },
        {
          localDate: addDays(week, 1),
          source: 'health_connect',
          count: 6000,
          clientUpdatedAt: new Date().toISOString(),
        },
      ],
    }).expect(200);
    // Food: 40 g protein / 1410 kcal on Monday, 100 g / 1360 kcal on Tuesday. Water 3000 ml Monday.
    await nutritionSync(auth, {
      foodEntries: [
        quickFood(istAt(week, '13:00'), 40, 200, 50),
        quickFood(istAt(addDays(week, 1), '13:00'), 100, 150, 40),
      ],
      waterEntries: [water(istAt(week, '09:00'), 3000)],
    }).expect(200);
    const squat = await exerciseId('goblet-squat');
    await workoutSync(auth, [
      session(squat, istAt(addDays(week, 1), '18:00'), [
        { weightKg: 20, reps: 10 },
        { weightKg: 22, reps: 8 },
      ]),
    ]).expect(200);

    const res = await request(app)
      .get('/v1/progress/summary')
      .query({ range: 'week', date: addDays(week, 3) })
      .set(auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const s = res.body;
    expect(s).toMatchObject({
      range: 'week',
      from: week,
      to: addDays(week, 6),
      elapsedDays: 7,
      timezone: IST,
    });
    expect(s.weight).toMatchObject({
      n: 3,
      spanDays: 14,
      latestKg: 68.6,
      statement: 'losing',
      confidence: 'low',
      goal: 'weight_loss',
      windowFrom: addDays(week, -21),
    });
    expect(s.weight.rateKgPerWeek).toBeCloseTo(-0.7, 6);
    expect(s.weight.message).toContain('0.7 kg');
    const protein = s.intake.targets.proteinG as number;
    expect(s.intake).toMatchObject({
      loggedDays: 2,
      avgKcal: 1385, // (1410 + 1360) / 2
      avgProteinG: 70, // (40 + 100) / 2
      daysProteinMet: [40, 100].filter((p) => p >= 0.9 * protein).length,
    });
    expect(s.intake.days[0]).toMatchObject({
      localDate: week,
      logged: true,
      kcal: 1410,
      proteinG: 40,
    });
    expect(s.intake.days[2]).toMatchObject({ logged: false, kcal: null });
    expect(s.water).toMatchObject({ daysLogged: 1, avgMl: 3000 });
    expect(s.water.days[0]).toMatchObject({ ml: 3000, met: 3000 >= s.water.targetMl });
    // 20×10 + 22×8 = 376 kg; no plan was active last week, so the session is "extra".
    expect(s.workouts).toMatchObject({
      sessions: 1,
      setCount: 2,
      volumeKg: 376,
      adherence: { scheduled: 0, done: 0, extra: 1, pct: null },
    });
    expect(s.workouts.e1rm[0]).toMatchObject({
      exerciseId: squat,
      lastKg: Math.max(e1rm(20, 10)!, e1rm(22, 8)!),
      changeKg: null, // one session: no change claimed
    });
    expect(s.workouts.e1rm[0].name).toBeTruthy();
    expect(s.sleep).toEqual({ nights: 2, avgHours: 6.5, avgQuality: 4 });
    expect(s.steps).toMatchObject({ daysLogged: 2, avgSteps: 5000, totalSteps: 10_000 });
    expect(s.heatmap.map((d: { level: number }) => d.level).slice(0, 3)).toEqual([
      1 + Number(s.water.days[0].met), // logged (+ water if the target was met)
      2, // workout + logged
      0,
    ]);
    expect(s.insights.map((i: { code: string }) => i.code)).toContain('logging_gaps');
    expect(s.insights.every((i: { message: string }) => i.message.length > 0)).toBe(true);

    const hi = await request(app)
      .get('/v1/progress/summary')
      .query({ date: week })
      .set(auth)
      .set('Accept-Language', 'hi');
    expect(hi.body.weight.message).toContain('किलो');
    const future = await request(app)
      .get('/v1/progress/summary')
      .query({ date: addDays(todayIn(IST), 14) })
      .set(auth);
    expect(future.status).toBe(400);

    const month = await request(app)
      .get('/v1/progress/summary')
      .query({ range: 'month', date: '2026-02-10' })
      .set(auth);
    expect(month.body).toMatchObject({ from: '2026-02-01', to: '2026-02-28' });
  });

  it('hides calorie numbers for users screened for eating-disorder history', async () => {
    const { auth } = await ready();
    await request(app)
      .put('/v1/privacy/consents/health_data_processing')
      .set(auth)
      .send({ granted: true, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion })
      .expect(200);
    await request(app)
      .put('/v1/health-profile')
      .set(auth)
      .send({
        readiness: {
          heart_condition: false,
          chest_pain: false,
          dizziness: false,
          other_chronic_condition: true,
          chronic_medication: false,
          bone_joint_problem: false,
          medically_supervised_only: false,
        },
        conditions: ['eating_disorder_history'],
        medications: [],
        injuries: [],
        pregnancy: 'none',
      })
      .expect(200);
    const today = todayIn(IST);
    await nutritionSync(auth, {
      foodEntries: [0, 1, 2].map((d) => quickFood(istAt(addDays(today, -d), '00:10'), 20, 300, 80)),
    }).expect(200);
    const s = (await request(app).get('/v1/progress/summary').set(auth)).body;
    expect(s.display.showCalorieNumbers).toBe(false);
    expect(s.intake.targets.kcal).toBeNull();
    expect(s.intake.avgKcal).toBeNull();
    expect(s.intake.days.every((d: { kcal: number | null }) => d.kcal === null)).toBe(true);
    expect(s.insights.some((i: { code: string }) => i.code.startsWith('calories_'))).toBe(false);
    const csv = await request(app)
      .get('/v1/progress/export.csv')
      .query({ from: addDays(today, -2), to: today })
      .set(auth);
    expect(csv.text.split('\r\n')[0]).not.toContain('kcal');
    const dash = (await request(app).get('/v1/dashboard/today').set(auth)).body;
    expect(dash.nutrition.totals.kcal).toBeNull();
  });

  it('exports CSV per day, owner only, rate-limited', async () => {
    const { auth } = await ready();
    const other = await ready('ravi@example.com');
    const day = addDays(todayIn(IST), -2);
    await progressSync(auth, {
      bodyMetrics: [weighIn(68.6, istAt(day, '07:00'), { waistCm: 81 })],
    }).expect(200);
    await nutritionSync(auth, {
      foodEntries: [quickFood(istAt(day, '13:00'), 40, 200, 50)],
      waterEntries: [water(istAt(day, '09:00'), 1500)],
    }).expect(200);
    const res = await request(app)
      .get('/v1/progress/export.csv')
      .query({ from: day, to: addDays(day, 1) })
      .set(auth);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain(`nutrix-progress-${day}`);
    expect(res.headers['cache-control']).toBe('no-store');
    const lines = res.text.trim().split('\r\n');
    expect(lines[0]).toBe(
      'date,weight_kg,waist_cm,chest_cm,arm_cm,hip_cm,thigh_cm,neck_cm,body_fat_pct,food_entries,kcal,protein_g,water_ml,workouts,sets,volume_kg,workout_min,steps,sleep_hours,sleep_quality',
    );
    expect(lines[1]).toBe(`${day},68.6,81,,,,,,,1,1410,40,1500,0,0,0,0,,,`);
    expect(lines[2]).toBe(`${addDays(day, 1)},,,,,,,,,0,,,0,0,0,0,0,,,`);
    const theirs = await request(app)
      .get('/v1/progress/export.csv')
      .query({ from: day, to: day })
      .set(other.auth);
    expect(theirs.text.trim().split('\r\n')[1]).toBe(`${day},,,,,,,,,0,,,0,0,0,0,0,,,`);

    expect(
      (
        await request(app)
          .get('/v1/progress/export.csv')
          .query({ from: '2024-01-01', to: day })
          .set(auth)
      ).status,
    ).toBe(400);
    expect(
      (await request(app).get('/v1/progress/export.csv').query({ from: day }).set(auth)).status,
    ).toBe(400);
    let last = 0;
    for (let i = 0; i < 10; i++)
      last = (
        await request(app).get('/v1/progress/export.csv').query({ from: day, to: day }).set(auth)
      ).status;
    expect(last).toBe(429);
  });

  it('renders the PDF report in English and Hindi (Devanagari font embedded)', async () => {
    const { auth } = await ready();
    await progressSync(auth, { bodyMetrics: [weighIn(67.9, new Date())] }).expect(200);
    const en = await request(app)
      .get('/v1/progress/report.pdf')
      .query({ range: 'week' })
      .set(auth)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          cb(null, Buffer.concat(chunks));
        });
      });
    expect(en.status).toBe(200);
    expect(en.headers['content-type']).toBe('application/pdf');
    expect(en.headers['content-disposition']).toMatch(
      /^attachment; filename="?nutrix-week-\d{4}-\d{2}-\d{2}\.pdf"?$/,
    );
    const enBody = en.body as Buffer;
    expect(enBody.subarray(0, 5).toString()).toBe('%PDF-');
    expect(enBody.toString('latin1')).toContain('NotoSans');
    expect(enBody.toString('latin1')).not.toContain('NotoSansDevanagari');

    const hi = await request(app)
      .get('/v1/progress/report.pdf')
      .query({ range: 'month' })
      .set(auth)
      .set('Accept-Language', 'hi')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          cb(null, Buffer.concat(chunks));
        });
      });
    expect(hi.status).toBe(200);
    expect((hi.body as Buffer).toString('latin1')).toContain('NotoSansDevanagari');
  });
});

describe('weekly reports and push', () => {
  it('runs after Monday 06:00 local, once, defers the push until quiet hours end', async () => {
    const { auth, userId } = await ready();
    const thisMonday = mondayOf(todayIn(IST));
    const nextMonday = addDays(thisMonday, 7);
    await enable(auth, { weekly_report: { push: true } }, TOKEN_A);

    // Monday 05:30: not due yet for this week (the job may still catch up older weeks, but the
    // account didn't exist then).
    rebuild(() => istAt(nextMonday, '05:30'));
    expect(await services.weeklyReports.run()).toMatchObject({ generated: 0 });
    rebuild(() => istAt(nextMonday, '06:30'));
    expect(await services.weeklyReports.run()).toMatchObject({ generated: 1 });
    expect(await services.weeklyReports.run()).toMatchObject({ generated: 0 });
    const report = await WeeklyReport.findOne({ userId }).lean();
    expect(report).toMatchObject({
      weekStart: thisMonday,
      weekEnd: addDays(thisMonday, 6),
      engineVersion: 'progress-1',
    });

    const note = await Notification.findOne({ userId, category: 'weekly_report' }).lean();
    expect(note).toMatchObject({
      code: 'weekly_report_ready',
      push: 'deferred',
      link: `nutrix://progress/weekly/${thisMonday}`,
    });
    expect(push.sent).toEqual([]);
    rebuild(() => istAt(nextMonday, '07:05'));
    expect(await services.notifications.flushDeferred()).toEqual({ sent: 1, dropped: 0 });
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]).toMatchObject({
      to: TOKEN_A,
      title: 'Your weekly report is ready',
      channelId: 'weekly_report',
    });
    expect((await Notification.findById(note!._id).lean())!.push).toBe('sent');

    const list = await request(app).get('/v1/progress/weekly-reports').set(auth);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].weekStart).toBe(thisMonday);
    const one = await request(app)
      .get(`/v1/progress/weekly-reports/${thisMonday}`)
      .set(auth)
      .set('Accept-Language', 'hi');
    expect(one.status).toBe(200);
    expect(one.body.summary.from).toBe(thisMonday);
    expect(one.body.summary.weight.message).toMatch(/[\u0900-\u097F]/);
    const other = await ready('ravi@example.com');
    expect(
      (await request(app).get(`/v1/progress/weekly-reports/${thisMonday}`).set(other.auth)).status,
    ).toBe(404);
    const dash = await request(app).get('/v1/dashboard/today').set(auth);
    expect(dash.body.weeklyReport.weekStart).toBe(thisMonday);
  });

  it('removes tokens Expo reports as DeviceNotRegistered', async () => {
    const { auth, userId } = await ready();
    await enable(auth, { achievements: { push: true } }, TOKEN_A);
    await request(app)
      .post('/v1/notifications/push-tokens')
      .set(auth)
      .send({ token: TOKEN_B, platform: 'android' })
      .expect(201);
    rebuild(() => istAt(todayIn(IST), '12:00'));
    push.gone.add(TOKEN_B);
    await services.notifications.notify(userId, {
      category: 'achievements',
      code: 'achievement_earned',
      params: { badge__en: 'X', badge__hi: 'X', description__en: 'Y', description__hi: 'Y' },
    });
    expect(push.sent.map((m) => m.to).sort()).toEqual([TOKEN_A, TOKEN_B]);
    expect((await PushToken.find({ userId }).lean()).map((t) => t.token)).toEqual([TOKEN_A]);

    expect(
      (
        await request(app)
          .post('/v1/notifications/push-tokens')
          .set(auth)
          .send({ token: 'not-a-token-x', platform: 'android' })
      ).status,
    ).toBe(400);
    // Signing in on another account moves the device token.
    const other = await ready('ravi@example.com');
    await request(app)
      .post('/v1/notifications/push-tokens')
      .set(other.auth)
      .send({ token: TOKEN_A, platform: 'android' })
      .expect(201);
    expect(await PushToken.countDocuments({ userId })).toBe(0);
    await request(app)
      .delete('/v1/notifications/push-tokens')
      .set(other.auth)
      .send({ token: TOKEN_A })
      .expect(204);
    expect(await PushToken.countDocuments()).toBe(0);
  });
});

describe('reminders', () => {
  it('meal and water reminders: local time, quiet hours, de-dup and "already done"', async () => {
    const { auth, userId } = await ready();
    const today = todayIn(IST);
    await enable(
      auth,
      {
        meal_logging_reminder: { enabled: true, push: true, time: '20:00' },
        water_reminder: { enabled: true, push: true, time: '15:00' },
      },
      TOKEN_A,
    );

    rebuild(() => istAt(today, '20:07'));
    expect(await services.reminders.run()).toEqual({ sent: 1, checked: 1 });
    expect(push.sent[0]).toMatchObject({ title: 'Log your meals' });
    expect(await services.reminders.run()).toEqual({ sent: 0, checked: 1 }); // de-dup
    rebuild(() => istAt(today, '20:16'));
    expect((await services.reminders.run()).sent).toBe(0); // outside the window

    // Water: below target → reminded with the numbers; at target → nothing.
    const yesterday = addDays(today, -1);
    await nutritionSync(auth, { waterEntries: [water(istAt(yesterday, '09:00'), 500)] }).expect(
      200,
    );
    rebuild(() => istAt(yesterday, '15:05'));
    expect((await services.reminders.run()).sent).toBe(1);
    const n = await Notification.findOne({ userId, category: 'water_reminder' }).lean();
    expect(n!.params).toMatchObject({ ml: 500 });
    expect(push.sent[0]!.body).toMatch(/^You've had 500 ml of your \d+ ml today\.$/);
    const target = (n!.params as { targetMl: number }).targetMl;
    const dayBefore = addDays(today, -2);
    await nutritionSync(auth, { waterEntries: [water(istAt(dayBefore, '09:00'), target)] }).expect(
      200,
    );
    rebuild(() => istAt(dayBefore, '15:05'));
    expect((await services.reminders.run()).sent).toBe(0);

    // Quiet hours win over a reminder set inside them; a logged day gets no meal reminder.
    await enable(auth, { meal_logging_reminder: { time: '22:30' } });
    rebuild(() => istAt(addDays(today, 1), '22:31'));
    expect((await services.reminders.run()).sent).toBe(0);
    await enable(auth, { meal_logging_reminder: { time: '21:00' } });
    await nutritionSync(auth, {
      foodEntries: [quickFood(istAt(dayBefore, '13:00'), 20, 50, 10)],
    }).expect(200);
    rebuild(() => istAt(dayBefore, '21:02'));
    expect((await services.reminders.run()).sent).toBe(0);
  });

  it('workout reminder only on scheduled days without a completed session (New York user)', async () => {
    const { auth, userId } = await ready('sam@example.com', NY);
    await enable(auth, { workout_reminder: { enabled: true, push: false, time: '07:00' } });
    const plan = await WorkoutPlan.findOne({ userId, status: 'active' }).lean();
    const weekdays = new Set(plan!.schedule.map((s) => s.weekday));
    let scheduled = plan!.startLocalDate;
    while (!weekdays.has(weekdayOf(scheduled))) scheduled = addDays(scheduled, 1);
    let rest = plan!.startLocalDate;
    while (weekdays.has(weekdayOf(rest))) rest = addDays(rest, 1);
    // 07:05 in New York (EST in winter, EDT in summer: let Intl decide).
    const nyAt = (date: string) => {
      const guess = new Date(`${date}T12:05:00Z`);
      const offsetH =
        12 -
        Number(
          new Intl.DateTimeFormat('en-GB', {
            timeZone: NY,
            hour: '2-digit',
            hourCycle: 'h23',
          }).format(guess),
        );
      return new Date(`${date}T${String(7 + offsetH).padStart(2, '0')}:05:00Z`);
    };

    rebuild(() => nyAt(rest));
    expect((await services.reminders.run()).sent).toBe(0);
    rebuild(() => nyAt(scheduled));
    expect((await services.reminders.run()).sent).toBe(1);
    const inbox = await request(app).get('/v1/notifications').set(auth);
    expect(inbox.body.items[0]).toMatchObject({
      category: 'workout_reminder',
      link: 'nutrix://workouts/today',
    });
    expect(inbox.body.items[0].body).toContain("Today's workout:");
    expect(push.sent).toEqual([]); // inbox only

    // A completed session that day: no reminder (next week's same weekday).
    const next = addDays(scheduled, 7);
    const at = new Date();
    await WorkoutSession.collection.insertOne({
      userId: new mongoose.Types.ObjectId(userId),
      clientId: ulid(),
      localDate: next,
      startedAt: at,
      status: 'completed',
      exercises: [],
      totals: { volumeKg: 0, setCount: 0, durationMin: 30, muscleSets: {} },
      clientUpdatedAt: at,
      payloadHash: 'x',
      syncedAt: at,
      schemaVersion: 1,
      createdAt: at,
      updatedAt: at,
    });
    rebuild(() => nyAt(next));
    expect((await services.reminders.run()).sent).toBe(0);
    expect(dayNumber(next) - dayNumber(scheduled)).toBe(7);
  });
});

describe('inbox, preferences and dashboard', () => {
  it('paginates, counts unread, marks read (owner only)', async () => {
    const { auth, userId } = await ready();
    const other = await ready('ravi@example.com');
    for (const i of [1, 2, 3])
      await services.notifications.notify(userId, {
        category: 'coach',
        code: 'weekly_report_ready',
        params: { weekStart: `2026-12-0${i}` },
      });
    const p1 = await request(app).get('/v1/notifications').query({ limit: 2 }).set(auth);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.unreadCount).toBe(3);
    expect(p1.body.items[0].body).toContain('2026-12-03');
    const p2 = await request(app)
      .get('/v1/notifications')
      .query({ limit: 2, cursor: p1.body.nextCursor })
      .set(auth);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    expect(
      (await request(app).get('/v1/notifications').query({ cursor: 'garbage' }).set(auth)).status,
    ).toBe(400);

    const id = p2.body.items[0].id as string;
    expect((await request(app).post(`/v1/notifications/${id}/read`).set(other.auth)).status).toBe(
      404,
    );
    expect((await request(app).post(`/v1/notifications/${id}/read`).set(auth)).body).toEqual({
      unreadCount: 2,
    });
    expect((await request(app).post(`/v1/notifications/${id}/read`).set(auth)).body).toEqual({
      unreadCount: 2,
    });
    expect((await request(app).get('/v1/notifications/unread-count').set(auth)).body).toEqual({
      unreadCount: 2,
    });
    expect((await request(app).post('/v1/notifications/read-all').set(auth)).body).toEqual({
      marked: 2,
      unreadCount: 0,
    });
    expect((await request(app).get('/v1/notifications').set(other.auth)).body.items).toEqual([]);
  });

  it('preferences default to opt-in push and validate times', async () => {
    const { auth, userId } = await ready();
    const def = await request(app).get('/v1/notifications/preferences').set(auth);
    expect(def.body.quietHours).toEqual({ start: '22:00', end: '07:00' });
    expect(def.body.categories.workout_reminder).toEqual({
      enabled: false,
      push: false,
      time: '07:00',
    });
    expect(def.body.categories.weekly_report).toEqual({ enabled: true, push: false, time: null });
    const upd = await request(app)
      .patch('/v1/notifications/preferences')
      .set(auth)
      .send({
        categories: { weekly_report: { push: true, time: '09:00' } },
        quietHours: { start: '23:00', end: '06:00' },
      });
    expect(upd.body.categories.weekly_report).toEqual({ enabled: true, push: true, time: null });
    expect(upd.body.quietHours).toEqual({ start: '23:00', end: '06:00' });
    expect(
      (
        await request(app)
          .patch('/v1/notifications/preferences')
          .set(auth)
          .send({ quietHours: { start: '25:00', end: '06:00' } })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch('/v1/notifications/preferences')
          .set(auth)
          .send({ categories: { spam: {} } })
      ).status,
    ).toBe(400);
    // Off means no inbox item either.
    await request(app)
      .patch('/v1/notifications/preferences')
      .set(auth)
      .send({ categories: { coach: { enabled: false } } });
    expect(
      await services.notifications.notify(userId, { category: 'coach', code: 'x' }),
    ).toBeNull();
  });

  it('dashboard/today gathers today in one call', async () => {
    const { auth } = await ready();
    const now = new Date();
    await progressSync(auth, {
      steps: [
        {
          localDate: todayIn(IST),
          source: 'manual',
          count: 2500,
          clientUpdatedAt: now.toISOString(),
        },
      ],
      sleep: [
        {
          clientId: ulid(),
          localDate: todayIn(IST),
          hours: 7.5,
          source: 'manual',
          clientUpdatedAt: now.toISOString(),
        },
      ],
    }).expect(200);
    const res = await request(app).get('/v1/dashboard/today').set(auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      date: todayIn(IST),
      timezone: IST,
      steps: { count: 2500, source: 'manual' },
      sleep: { hours: 7.5, quality: null },
      unreadNotifications: 0,
      pendingCoachProposals: null, // AI is off
      weeklyReport: null,
    });
    expect(res.body.workout).toMatchObject({ completed: false, inProgress: false });
    expect(typeof res.body.workout.scheduled).toBe('boolean');
    expect(res.body.nutrition).toMatchObject({ entries: 0 });
    expect(res.body.water).toMatchObject({ ml: 0 });
    expect(res.body.streaks.logging).toEqual({ current: 0, longest: 0, lastLocalDate: null });

    // Before onboarding: no plan, no nutrition, still 200.
    const fresh = await signUp('new@example.com');
    const early = await request(app).get('/v1/dashboard/today').set(fresh.auth);
    expect(early.status, JSON.stringify(early.body)).toBe(200);
    expect(early.body).toMatchObject({ workout: null, nutrition: null, water: null });
  });

  it('deleteForUser erases everything the progress services store', async () => {
    const { auth, userId } = await ready();
    await progressSync(auth, {
      bodyMetrics: [weighIn(67, new Date())],
      steps: [
        {
          localDate: todayIn(IST),
          source: 'manual',
          count: 1,
          clientUpdatedAt: new Date().toISOString(),
        },
      ],
    }).expect(200);
    await enable(auth, { coach: { push: true } }, TOKEN_A);
    await services.weeklyReports.generate(userId, mondayOf(todayIn(IST)));
    await services.progressLogs.deleteForUser(userId);
    await services.progress.deleteForUser(userId);
    await services.notifications.deleteForUser(userId);
    await services.weeklyReports.deleteForUser(userId);
    for (const model of [
      BodyMetric,
      StepLog,
      UserAchievement,
      WeeklyReport,
      PushToken,
      NotificationPreferences,
      Notification,
    ] as unknown as mongoose.Model<{ userId: unknown }>[])
      expect(await model.countDocuments({ userId }), model.modelName).toBe(0);
  });
});
