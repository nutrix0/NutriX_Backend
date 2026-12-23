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
import { localDateIn, weekdayOf } from '../../src/engine/workout/session.js';
import { Consent } from '../../src/modules/consents/consent.model.js';
import { HealthProfile } from '../../src/modules/health/health-profile.model.js';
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
  PersonalRecord,
  IdempotencyRecord,
] as unknown as mongoose.Model<object>[];

const CONTENT: unknown = JSON.parse(readFileSync('content/exercises.json', 'utf8'));

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_workouts_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  await importExercises(Exercise, CONTENT, { reviewedBy: 'test' });
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of USER_MODELS) await model.deleteMany({});
  services = buildServices(testServicesEnv(), silentLogger, testAdapters());
  app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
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

async function onboard(auth: Record<string, string>, steps: Record<string, object> = STEPS) {
  for (const [step, data] of Object.entries(steps)) {
    const res = await request(app).patch(`/v1/onboarding/steps/${step}`).set(auth).send(data);
    expect(res.status, `${step}: ${JSON.stringify(res.body)}`).toBe(200);
  }
  await request(app).post('/v1/onboarding/complete').set(auth).expect(200);
}

async function ready(email?: string) {
  const user = await signUp(email);
  await onboard(user.auth);
  return user;
}

const exerciseId = async (slug: string) =>
  (await Exercise.findOne({ slug }).lean())!._id.toHexString();

const completedSession = (
  exId: string,
  sets: { weightKg?: number; reps?: number }[],
  overrides: object = {},
) => {
  const startedAt = new Date(Date.now() - 2 * 3_600_000);
  return {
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
    ...overrides,
  };
};

const sync = (auth: Record<string, string>, sessions: object[], key = ulid()) =>
  request(app)
    .post('/v1/workout-sessions/sync')
    .set(auth)
    .set('Idempotency-Key', key)
    .send({ sessions });

describe('migration 20261224000000-workouts', () => {
  it('model indexes match the migration exactly', async () => {
    for (const model of [
      Exercise,
      WorkoutPlan,
      WorkoutSession,
      PersonalRecord,
      IdempotencyRecord,
    ] as unknown as mongoose.Model<object>[]) {
      const diff = await model.diffIndexes();
      expect({ model: model.modelName, ...diff }).toEqual({
        model: model.modelName,
        toDrop: [],
        toCreate: [],
      });
    }
  });

  it('enforces one active plan per user and valid client ids', async () => {
    const userId = new mongoose.Types.ObjectId();
    const plan = {
      userId,
      status: 'active',
      source: 'custom',
      startLocalDate: '2026-12-01',
      days: [],
      schedule: [],
      version: 1,
    };
    await db.collection('workout_plans').insertOne({ ...plan });
    await expect(db.collection('workout_plans').insertOne({ ...plan })).rejects.toThrow(
      /duplicate key/,
    );
    await expect(
      db.collection('workout_sessions').insertOne({
        userId,
        clientId: 'not-a-ulid',
        localDate: '2026-12-01',
        startedAt: new Date(),
        status: 'completed',
        totals: {},
      }),
    ).rejects.toThrow(/validation/i);
  });

  it('down refuses to drop collections with user data; up is re-runnable', async () => {
    await ready();
    const migration = await loadMigration('20261224000000-workouts.js');
    await expect(migration.down(db)).rejects.toThrow(/refusing to drop/i);
    await migration.up(db);
  });

  it('imports content idempotently and resolves relations', async () => {
    const again = await importExercises(Exercise, CONTENT);
    expect(again.created).toBe(0);
    expect(again.unchanged + again.updated).toBeGreaterThanOrEqual(150);
    const withAlternatives = await Exercise.countDocuments({
      'alternativeIds.0': { $exists: true },
    });
    expect(withAlternatives).toBeGreaterThan(50);
    await expect(
      importExercises(Exercise, { version: 1, exercises: [{ slug: 'Bad Slug' }] }),
    ).rejects.toThrow(/invalid/);
  });
});

describe('exercise library', () => {
  it('is public and cacheable, with Hinglish search', async () => {
    const res = await request(app).get('/v1/public/exercises').query({ q: 'baithak' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('public');
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items[0]).not.toHaveProperty('safeForUser');

    const detail = await request(app).get(
      `/v1/public/exercises/${res.body.items[0].slug as string}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.instructions.length).toBeGreaterThan(0);
    expect((await request(app).get('/v1/public/exercises/does-not-exist')).status).toBe(404);

    const hindi = await request(app)
      .get('/v1/public/exercises')
      .set('Accept-Language', 'hi')
      .query({ limit: 1 });
    expect(hindi.body.items[0].name).toMatch(/[\u0900-\u097F]/);
  });

  it('flags exercises that are unsafe for the signed-in user', async () => {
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
          other_chronic_condition: false,
          chronic_medication: false,
          bone_joint_problem: true,
          medically_supervised_only: false,
        },
        conditions: [],
        medications: [],
        injuries: [{ area: 'wrist', current: true }],
        pregnancy: 'none',
      })
      .expect(200);
    const pushUp = await request(app).get('/v1/exercises/push-up').set(auth);
    expect(pushUp.status).toBe(200);
    expect(pushUp.body.safeForUser).toBe(false);
    expect(pushUp.body.reasons[0]).toMatchObject({
      kind: 'contraindicated',
      tags: ['no_wrist_loading'],
    });

    const suitable = await request(app)
      .get('/v1/exercises')
      .set(auth)
      .query({ suitableOnly: 'true', limit: 100 });
    expect(suitable.body.items.every((e: { safeForUser: boolean }) => e.safeForUser)).toBe(true);
    expect(suitable.body.items.some((e: { slug: string }) => e.slug === 'push-up')).toBe(false);
    expect((await request(app).get('/v1/exercises')).status).toBe(401);
  });
});

describe('plans', () => {
  it('creates a starter plan when onboarding completes', async () => {
    const { auth } = await ready();
    const res = await request(app).get('/v1/workout-plans/active').set(auth);
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBe('"v1"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      status: 'active',
      source: 'template',
      split: 'full_body',
      version: 1,
    });
    expect(res.body.days).toHaveLength(3);
    expect(res.body.validation.valid).toBe(true);
    expect(res.body.days[0].items[0].exercise.name).toBeTruthy();
    // Home user with dumbbells: nothing needs gym-only equipment.
    for (const day of res.body.days) {
      for (const item of day.items) expect(item.exercise.location).toContain('home');
    }
  });

  it('is unavailable before onboarding and keeps one active plan', async () => {
    const { auth } = await signUp();
    expect((await request(app).get('/v1/workout-plans/active').set(auth)).body.code).toBe(
      'NO_ACTIVE_PLAN',
    );
    expect((await request(app).post('/v1/workout-plans/from-template').set(auth)).body.code).toBe(
      'ONBOARDING_INCOMPLETE',
    );
    await onboard(auth);
    const second = await request(app).post('/v1/workout-plans/from-template').set(auth);
    expect(second.status).toBe(201);
    const list = await request(app).get('/v1/workout-plans').set(auth);
    expect(list.body.items.map((p: { status: string }) => p.status)).toEqual([
      'active',
      'archived',
    ]);
    const archived = list.body.items[1].id as string;
    expect(
      (
        await request(app)
          .delete(`/v1/workout-plans/${second.body.id as string}`)
          .set(auth)
      ).status,
    ).toBe(409);
    expect((await request(app).delete(`/v1/workout-plans/${archived}`).set(auth)).status).toBe(204);
  });

  it('validates custom plans with the same safety rules', async () => {
    const { auth } = await ready();
    const squat = await exerciseId('goblet-squat');
    const body = {
      name: 'My plan',
      schedule: [{ weekday: 1, dayIndex: 0 }],
      days: [
        {
          dayIndex: 0,
          title: 'Legs',
          items: [{ exerciseId: squat, sets: 3, repRange: [8, 12], restSec: 90, targetRpe: 9.5 }],
        },
      ],
    };
    const tooHard = await request(app).post('/v1/workout-plans').set(auth).send(body);
    expect(tooHard.status).toBe(422);
    expect(tooHard.body.code).toBe('PLAN_INVALID');
    expect(tooHard.body.errors[0]).toMatchObject({
      code: 'rpe_above_cap',
      path: 'body.days.0.items.0.targetRpe',
    });

    body.days[0]!.items[0]!.targetRpe = 7;
    const draft = await request(app).post('/v1/workout-plans').set(auth).send(body);
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body).toMatchObject({ status: 'draft', source: 'custom', name: 'My plan' });
    expect(draft.body.validation.warnings.map((w: { code: string }) => w.code)).toContain(
      'schedule_differs_from_profile',
    );

    const activated = await request(app)
      .post(`/v1/workout-plans/${draft.body.id as string}/activate`)
      .set(auth);
    expect(activated.body.status).toBe('active');
    expect(await WorkoutPlan.countDocuments({ status: 'active' })).toBe(1);
  });

  it('requires If-Match for edits and rejects stale versions', async () => {
    const { auth } = await ready();
    const plan = (await request(app).get('/v1/workout-plans/active').set(auth)).body;
    const url = `/v1/workout-plans/${plan.id as string}`;
    expect((await request(app).patch(url).set(auth).send({ name: 'Renamed' })).status).toBe(428);
    expect(
      (await request(app).patch(url).set(auth).set('If-Match', '"v9"').send({ name: 'Renamed' }))
        .status,
    ).toBe(412);
    const ok = await request(app)
      .patch(url)
      .set(auth)
      .set('If-Match', plan.etag as string)
      .send({ name: 'Renamed' });
    expect(ok.status).toBe(200);
    expect(ok.headers.etag).toBe('"v2"');
    expect(ok.body).toMatchObject({ name: 'Renamed', source: 'custom' });
  });

  it('swaps an exercise for a safe alternative', async () => {
    const { auth } = await ready();
    const plan = (await request(app).get('/v1/workout-plans/active').set(auth)).body;
    const item = plan.days[0].items[0];
    const alts = await request(app)
      .get(`/v1/workout-plans/${plan.id as string}/items/${item.itemId as string}/alternatives`)
      .set(auth);
    expect(alts.status).toBe(200);
    expect(alts.body.alternatives.length).toBeGreaterThan(0);
    const pick = alts.body.alternatives[0];
    const swapped = await request(app)
      .post(`/v1/workout-plans/${plan.id as string}/items/${item.itemId as string}/swap`)
      .set(auth)
      .send({ exerciseId: pick.id });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(200);
    expect(swapped.body.days[0].items[0]).toMatchObject({
      itemId: item.itemId,
      exerciseId: pick.id,
    });
    expect(swapped.body.version).toBe(2);
  });

  it('does not leak other users’ plans', async () => {
    const a = await ready('a@example.com');
    const b = await ready('b@example.com');
    const planA = (await request(app).get('/v1/workout-plans/active').set(a.auth)).body;
    expect(
      (
        await request(app)
          .get(`/v1/workout-plans/${planA.id as string}`)
          .set(b.auth)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/v1/workout-plans/${planA.id as string}/activate`)
          .set(b.auth)
      ).status,
    ).toBe(404);
  });

  it('localizes generated plans in Hindi', async () => {
    const { auth } = await ready();
    const res = await request(app)
      .get('/v1/workout-plans/active')
      .set(auth)
      .set('Accept-Language', 'hi');
    expect(res.body.name).toMatch(/प्लान/);
    expect(res.body.days[0].title).toMatch(/फ़ुल बॉडी/);
  });
});

describe('today and calendar', () => {
  it("shows today's workout in the user's time zone with suggestions", async () => {
    const { auth } = await ready();
    const today = localDateIn('Asia/Kolkata', new Date());
    const res = await request(app).get('/v1/workouts/today').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      date: today,
      weekday: weekdayOf(today),
      planWeek: 1,
      rampIn: true,
    });
    const plan = (await request(app).get('/v1/workout-plans/active').set(auth)).body;
    const scheduledToday = plan.schedule.some(
      (s: { weekday: number }) => s.weekday === weekdayOf(today),
    );
    expect(res.body.scheduled).toBe(scheduledToday);
    if (scheduledToday) {
      const item = res.body.day.items[0];
      expect(item.sets).toBeLessThanOrEqual(item.plannedSets);
      expect(item.suggestion.kind).toBe('start');
    } else {
      expect(res.body.nextWorkout).not.toBeNull();
    }

    const cal = await request(app)
      .get('/v1/workouts/calendar')
      .set(auth)
      .query({ from: today, to: today });
    expect(cal.body.days).toHaveLength(1);
    const tooLong = await request(app)
      .get('/v1/workouts/calendar')
      .set(auth)
      .query({ from: '2026-01-01', to: '2026-12-31' });
    expect(tooLong.status).toBe(400);

    const suggestions = await request(app).get('/v1/workouts/overload-suggestions').set(auth);
    expect(suggestions.body.days).toHaveLength(3);
  });
});

describe('offline session sync', () => {
  it('requires an Idempotency-Key and replays retries', async () => {
    const { auth } = await ready();
    const squat = await exerciseId('goblet-squat');
    const session = completedSession(squat, [
      { weightKg: 16, reps: 12 },
      { weightKg: 16, reps: 12 },
    ]);
    const noKey = await request(app)
      .post('/v1/workout-sessions/sync')
      .set(auth)
      .send({ sessions: [session] });
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const key = ulid();
    const first = await sync(auth, [session], key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.results[0]).toMatchObject({
      status: 'created',
      totals: { volumeKg: 384, setCount: 2, durationMin: 40 },
    });

    const retry = await sync(auth, [session], key);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);

    const reused = await sync(auth, [{ ...session, notes: 'changed' }], key);
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Same session, new key (e.g. app reinstalled): still idempotent by clientId.
    const again = await sync(auth, [session]);
    expect(again.body.results[0].status).toBe('unchanged');
    expect(await WorkoutSession.countDocuments()).toBe(1);
  });

  it('applies later edits, ignores stale ones, rejects bad sessions and detects records', async () => {
    const { auth } = await ready();
    const squat = await exerciseId('goblet-squat');
    const first = completedSession(squat, [{ weightKg: 16, reps: 10 }]);
    await sync(auth, [first]).expect(200);

    const later = {
      ...first,
      exercises: [
        {
          exerciseId: squat,
          sets: [{ clientSetId: 's0', setType: 'working', weightKg: 20, reps: 10 }],
        },
      ],
      clientUpdatedAt: new Date(Date.parse(first.clientUpdatedAt) + 60_000).toISOString(),
    };
    const updated = await sync(auth, [later]);
    expect(updated.body.results[0].status).toBe('updated');
    // A heavier set on the same session is not a "new" record vs itself (it is the baseline).
    expect(updated.body.newRecords).toEqual([]);

    const stale = { ...first, notes: 'old edit' };
    expect((await sync(auth, [stale])).body.results[0].status).toBe('stale');

    const second = completedSession(squat, [{ weightKg: 24, reps: 8 }], {
      startedAt: new Date(Date.now() - 3_600_000).toISOString(),
      endedAt: new Date(Date.now() - 1_800_000).toISOString(),
      clientUpdatedAt: new Date(Date.now() - 1_800_000).toISOString(),
    });
    const bad = completedSession('0123456789abcdef01234567', [{ weightKg: 10, reps: 5 }]);
    const noEnd = { ...completedSession(squat, [{ weightKg: 10, reps: 5 }]), endedAt: undefined };
    const batch = await sync(auth, [second, bad, noEnd]);
    expect(batch.body.results.map((r: { status: string }) => r.status)).toEqual([
      'created',
      'rejected',
      'rejected',
    ]);
    expect(batch.body.results[1].errors[0]).toMatchObject({ path: 'exercises.0.exerciseId' });
    expect(batch.body.results[2].errors[0]).toMatchObject({ path: 'endedAt' });
    expect(batch.body.newRecords.map((r: { type: string }) => r.type).sort()).toEqual([
      'e1rm',
      'max_weight',
    ]);
    // 24 kg × 8 = 192 kg is less volume than the earlier 20 kg × 10, so no volume record.

    const prs = await request(app).get('/v1/personal-records').set(auth);
    expect(
      prs.body.items[0].records.find((r: { type: string }) => r.type === 'max_weight').value,
    ).toBe(24);

    const history = await request(app).get('/v1/exercises/goblet-squat/history').set(auth);
    expect(history.body.entries).toHaveLength(2);
    expect(history.body.entries[0].maxWeightKg).toBe(24);

    // Deleting the record session recomputes records from what remains.
    const sessionId = batch.body.results[0].id as string;
    expect((await request(app).delete(`/v1/workout-sessions/${sessionId}`).set(auth)).status).toBe(
      204,
    );
    const after = await request(app).get('/v1/personal-records').set(auth);
    expect(
      after.body.items[0].records.find((r: { type: string }) => r.type === 'max_weight').value,
    ).toBe(20);

    const today = await request(app).get('/v1/workouts/volume').set(auth).query({ weeks: 2 });
    expect(today.body.weeks).toHaveLength(2);
    expect(today.body.target).toEqual({ min: 6, max: 10 });
  });

  it('keeps sessions private to their owner', async () => {
    const a = await ready('a@example.com');
    const b = await ready('b@example.com');
    const squat = await exerciseId('goblet-squat');
    const res = await sync(a.auth, [completedSession(squat, [{ weightKg: 16, reps: 10 }])]);
    const id = res.body.results[0].id as string;
    expect((await request(app).get(`/v1/workout-sessions/${id}`).set(b.auth)).status).toBe(404);
    expect((await request(app).delete(`/v1/workout-sessions/${id}`).set(b.auth)).status).toBe(404);
    expect((await request(app).get('/v1/workout-sessions').set(b.auth)).body.items).toEqual([]);
    const own = await request(app).get(`/v1/workout-sessions/${id}`).set(a.auth);
    expect(own.body.exercises[0].sets[0]).toMatchObject({ weightKg: 16, reps: 10 });
  });
});
