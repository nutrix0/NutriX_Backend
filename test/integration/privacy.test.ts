import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiUsage } from '../../src/ai/usage.model.js';
import { buildServices, type Services } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { IdempotencyRecord } from '../../src/core/http/idempotency.js';
import { CoachMemory } from '../../src/modules/coach/coach.models.js';
import type { EmailMessage } from '../../src/modules/email/email.templates.js';
import { renderEmail } from '../../src/modules/email/email.templates.js';
import { Food, Recipe } from '../../src/modules/nutrition/food.model.js';
import { importNutrition } from '../../src/modules/nutrition/nutrition-import.js';
import { EXPORT_EXCLUDED, maskToken } from '../../src/modules/privacy/data-export.js';
import {
  AccountDeletion,
  DeletionLink,
  DeletionRecord,
  PrivacyAudit,
} from '../../src/modules/privacy/privacy.models.js';
import { Achievement } from '../../src/modules/progress/progress.models.js';
import { importAchievements } from '../../src/modules/progress/achievement-import.js';
import { User } from '../../src/modules/users/user.model.js';
import { Exercise } from '../../src/modules/workouts/exercise.model.js';
import { importExercises } from '../../src/modules/workouts/exercise-import.js';
import {
  ADULT_DOB,
  CapturingOutbox,
  CURRENT_CONSENTS,
  fakeGoogle,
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
  '20261231000000-privacy.js',
];
const PRIVACY_MODELS = [
  AccountDeletion,
  DeletionLink,
  DeletionRecord,
  PrivacyAudit,
] as unknown as mongoose.Model<object>[];

/** Every registered model whose documents belong to a user, with how the user id is stored. */
function userModels() {
  return mongoose.modelNames().flatMap((name) => {
    const model = mongoose.model(name);
    const userPath = model.schema.path('userId') as mongoose.SchemaType | undefined;
    if (!userPath) return [];
    return [
      {
        model: model as mongoose.Model<object>,
        collection: model.collection.collectionName,
        stringId: userPath.instance === 'String',
      },
    ];
  });
}

const countFor = async (userId: string) => {
  const left: Record<string, number> = {};
  for (const { model, collection, stringId } of userModels()) {
    const n = await model.countDocuments({
      userId: stringId ? userId : new mongoose.Types.ObjectId(userId),
    });
    if (n > 0) left[collection] = n;
  }
  return left;
};

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let outbox: CapturingOutbox;
let env: ReturnType<typeof testServicesEnv>;
let google: Awaited<ReturnType<typeof fakeGoogle>>;
let clockOffsetMs = 0;

/** New services and app (same keys, so tokens stay valid); the clock is shifted by the offset. */
function rebuild() {
  outbox = new CapturingOutbox();
  services = buildServices(
    env,
    silentLogger,
    testAdapters({
      outbox,
      google: google.verifier,
      clock: () => new Date(Date.now() + clockOffsetMs),
    }),
  );
  app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_privacy_test',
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
  await importAchievements(
    Achievement,
    JSON.parse(readFileSync('content/achievements.json', 'utf8')) as unknown,
  );
  google = await fakeGoogle();
}, 180_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const { model } of userModels()) await model.deleteMany({});
  await User.deleteMany({});
  for (const model of PRIVACY_MODELS) await model.deleteMany({});
  clockOffsetMs = 0;
  env = testServicesEnv();
  rebuild();
});

const PASSWORD = 'correct horse battery';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function signUp(email = 'asha@example.com') {
  const res = await request(app)
    .post('/v1/auth/register')
    .send({ email, password: PASSWORD, dob: ADULT_DOB, consents: CURRENT_CONSENTS });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    auth: bearer(res.body.accessToken as string),
    refreshToken: res.body.refreshToken as string,
    userId: res.body.user.id as string,
    email,
  };
}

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

const HEALTH = {
  readiness: {
    heart_condition: false,
    chest_pain: false,
    dizziness: false,
    other_chronic_condition: true,
    chronic_medication: true,
    bone_joint_problem: false,
    medically_supervised_only: false,
  },
  conditions: ['pcos', 'thyroid_hypo'],
  medications: ['thyroid'],
  injuries: [{ area: 'knee', current: false }],
  pregnancy: 'none',
};

const PUSH_TOKEN = 'ExponentPushToken[abcdefghijklmnopqrstuv]';

/** A user with data in (nearly) every module: plans, logs, health, push, AI usage, coach. */
async function richUser(email = 'asha@example.com') {
  const user = await signUp(email);
  for (const [step, data] of Object.entries(STEPS)) {
    const res = await request(app).patch(`/v1/onboarding/steps/${step}`).set(user.auth).send(data);
    expect(res.status, `${step}: ${JSON.stringify(res.body)}`).toBe(200);
  }
  await request(app).post('/v1/onboarding/complete').set(user.auth).expect(200);
  await request(app)
    .put('/v1/privacy/consents/health_data_processing')
    .set(user.auth)
    .send({ granted: true, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion })
    .expect(200);
  await request(app).put('/v1/health-profile').set(user.auth).send(HEALTH).expect(200);
  await request(app).get('/v1/meal-plans/current').set(user.auth).expect(200);
  const now = new Date();
  await request(app)
    .post('/v1/progress/sync')
    .set(user.auth)
    .set('Idempotency-Key', ulid())
    .send({
      bodyMetrics: [
        {
          clientId: ulid(),
          measuredAt: now.toISOString(),
          weightKg: 67.5,
          source: 'manual',
          clientUpdatedAt: now.toISOString(),
        },
      ],
    })
    .expect(200);
  await request(app)
    .post('/v1/nutrition/sync')
    .set(user.auth)
    .set('Idempotency-Key', ulid())
    .send({
      waterEntries: [
        {
          clientId: ulid(),
          ml: 250,
          loggedAt: now.toISOString(),
          clientUpdatedAt: now.toISOString(),
        },
      ],
    })
    .expect(200);
  await request(app)
    .patch('/v1/notifications/preferences')
    .set(user.auth)
    .send({ categories: { workout_reminder: { enabled: true, push: true } } })
    .expect(200);
  await request(app)
    .post('/v1/notifications/push-tokens')
    .set(user.auth)
    .send({ token: PUSH_TOKEN, platform: 'android' })
    .expect(201);
  // Modules that need a live AI call to fill: write their documents directly.
  const uid = new mongoose.Types.ObjectId(user.userId);
  await AiUsage.create({
    userId: uid,
    feature: 'coach_chat',
    requestedModel: 'claude-haiku-5-5',
    model: 'claude-haiku-5-5',
    promptVersion: 'test',
    outcome: 'ok',
    inputTokens: 100,
    outputTokens: 50,
    costMicroUsd: 35,
    latencyMs: 900,
    createdAt: now,
  });
  await CoachMemory.create({
    userId: uid,
    fact: 'Prefers morning workouts',
    kind: 'routine',
    key: 'k1',
    sourceMessageId: new mongoose.Types.ObjectId(),
    conversationId: new mongoose.Types.ObjectId(),
    createdAt: now,
  });
  return user;
}

const sentTo = (to: string, template: EmailMessage['template']) =>
  outbox.sent.filter((m) => m.to === to && m.template === template);

// --------------------------------------------------------------------------------------------

describe('migration 20261231000000-privacy and coverage', () => {
  it('declares the same indexes as the models, and down refuses to drop proof of erasure', async () => {
    for (const model of PRIVACY_MODELS) {
      const diff = await model.diffIndexes();
      expect({ model: model.modelName, ...diff }).toEqual({
        model: model.modelName,
        toDrop: [],
        toCreate: [],
      });
    }
    await DeletionRecord.create({
      subjectHash: 'a'.repeat(64),
      emailHash: 'b'.repeat(64),
      requestedAt: new Date(),
      scheduledFor: new Date(),
      via: 'app',
      startedAt: new Date(),
      erasedAt: new Date(),
    });
    const migration = await loadMigration('20261231000000-privacy.js');
    await expect(migration.down(db)).rejects.toThrow(/deletion_records/);
  });

  it('refuses identifiers in proof-of-erasure records at the database level', async () => {
    await expect(
      db.collection('deletion_records').insertOne({
        subjectHash: 'a'.repeat(64),
        emailHash: 'b'.repeat(64),
        requestedAt: new Date(),
        scheduledFor: new Date(),
        via: 'app',
        startedAt: new Date(),
        email: 'asha@example.com',
      }),
    ).rejects.toThrow(/validation/i);
  });

  it('erases every collection that holds a user id (a new one must be added to the erasure)', () => {
    const covered = new Set(services.privacy.erasureCollections);
    const missing = userModels()
      .map((m) => m.collection)
      .filter((c) => !covered.has(c));
    expect(missing).toEqual([]);
    expect(userModels().length).toBeGreaterThan(25);
  });

  it('exports every collection that holds a user id, or says why not', () => {
    const exported = new Set([
      ...services.privacy.exportCollections,
      ...Object.keys(EXPORT_EXCLUDED),
    ]);
    const missing = userModels()
      .map((m) => m.collection)
      .filter((c) => !exported.has(c));
    expect(missing).toEqual([]);
  });
});

describe('GET /v1/privacy/export', () => {
  it('streams all of the user’s data as one JSON file, without secrets', async () => {
    const user = await richUser();
    const other = await signUp('ravi@example.com');

    const res = await request(app)
      .get('/v1/privacy/export')
      .set(user.auth)
      .set('X-Client-Platform', 'web')
      .buffer(true)
      .parse((r, cb) => {
        let text = '';
        r.setEncoding('utf8');
        r.on('data', (c: string) => (text += c));
        r.on('end', () => {
          cb(null, text);
        });
      });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['content-disposition']).toMatch(
      /attachment; filename="?nutrix-export-\d{4}-\d{2}-\d{2}\.json"?/,
    );
    const text = res.body as string;
    const data = JSON.parse(text) as Record<string, unknown> & {
      account: { email: string; id: string };
      health: { answers: { conditions: string[] } };
      pushTokens: { token: string }[];
    };
    expect(data.schemaVersion).toBe(1);
    expect(data.account).toMatchObject({ email: 'asha@example.com', id: user.userId });
    expect(data.health.answers.conditions).toEqual(['pcos', 'thyroid_hypo']);
    for (const key of [
      'profile',
      'consents',
      'targets',
      'workoutPlans',
      'mealPlans',
      'water',
      'bodyMetrics',
      'notificationPreferences',
      'aiUsage',
      'coachMemories',
      'sessions',
    ]) {
      expect((data[key] as unknown[]).length, key).toBeGreaterThan(0);
    }
    expect(data.pushTokens[0]?.token).toBe(maskToken(PUSH_TOKEN));
    expect(data.pushTokens[0]?.token).not.toBe(PUSH_TOKEN);
    // No hashes, ciphertext, other users or the push token itself.
    for (const secret of [
      'passwordHash',
      'TokenHash',
      'ipHash',
      'answersEnc',
      'wrappedKey',
      'payloadHash',
      'ravi@example.com',
      other.userId,
      PUSH_TOKEN,
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    const audit = await PrivacyAudit.find({ action: 'export' }).lean();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      channel: 'web',
      subjectHash: services.privacy.subjectHash(user.userId),
    });
    expect(JSON.stringify(audit)).not.toContain(user.userId);
  });

  it('leaves out health answers without consent, needs sign-in and allows 5 a day', async () => {
    const user = await signUp();
    await request(app).get('/v1/privacy/export').expect(401);
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get('/v1/privacy/export').set(user.auth);
      expect(res.status).toBe(200);
      if (i === 0) expect(JSON.parse(res.text)).toMatchObject({ health: null, workoutPlans: [] });
    }
    const limited = await request(app).get('/v1/privacy/export').set(user.auth);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(80_000);
    // Another user isn't affected.
    const other = await signUp('ravi@example.com');
    await request(app).get('/v1/privacy/export').set(other.auth).expect(200);
  });
});

describe('account deletion (signed in)', () => {
  it('re-authenticates, schedules 30 days out, signs out everywhere, and can be cancelled', async () => {
    const user = await signUp();
    expect((await request(app).get('/v1/privacy/deletion').set(user.auth)).body).toEqual({
      status: 'none',
    });

    const missing = await request(app).post('/v1/privacy/deletion').set(user.auth).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.errors[0].path).toBe('body.password');
    const wrong = await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .send({ password: 'not my password' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    const codeForPassword = await request(app).post('/v1/privacy/deletion/code').set(user.auth);
    expect(codeForPassword.status).toBe(409);

    const before = Date.now();
    const res = await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .set('X-Client-Platform', 'android')
      .send({ password: PASSWORD });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.status).toBe('scheduled');
    const scheduledFor = new Date(res.body.scheduledFor as string).getTime();
    expect(scheduledFor - before).toBeGreaterThanOrEqual(30 * 86_400_000 - 5_000);
    expect(scheduledFor - before).toBeLessThan(30 * 86_400_000 + 60_000);

    // Every session is gone, including the one that asked.
    await request(app).get('/v1/me').set(user.auth).expect(401);
    await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: user.refreshToken })
      .expect(401);
    const [email] = sentTo(user.email, 'deletion_scheduled');
    expect(email?.data).toMatchObject({
      scheduledFor: res.body.scheduledFor,
      manageUrl: 'https://nutrix.test/account/privacy',
    });
    expect(renderEmail(email!).text).toContain('Cancel deletion');
    expect((await User.findById(user.userId).lean())?.status).toBe('pending_deletion');

    // Signing in during the grace period works, and says when the account goes.
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.user.deletionScheduledFor).toBe(res.body.scheduledFor);
    const auth = bearer(login.body.accessToken as string);
    const refreshed = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: login.body.refreshToken });
    expect(refreshed.body.deletionScheduledFor).toBe(res.body.scheduledFor);
    expect((await request(app).get('/v1/me').set(auth)).body.deletionScheduledFor).toBe(
      res.body.scheduledFor,
    );

    // Asking again keeps the first date and sends nothing new.
    const again = await request(app)
      .post('/v1/privacy/deletion')
      .set(auth)
      .send({ password: PASSWORD });
    expect(again.status).toBe(202);
    expect(again.body.scheduledFor).toBe(res.body.scheduledFor);
    expect(sentTo(user.email, 'deletion_scheduled')).toHaveLength(1);

    // Reminders and other notifications stop while deletion is pending.
    expect(
      await services.notifications.notify(user.userId, {
        category: 'achievements',
        code: 'badge_earned',
      }),
    ).toBeNull();

    const cancel = await request(app).delete('/v1/privacy/deletion').set(auth);
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ status: 'none' });
    expect(sentTo(user.email, 'deletion_cancelled')).toHaveLength(1);
    expect((await User.findById(user.userId).lean())?.status).toBe('active');
    expect((await request(app).get('/v1/me').set(auth)).body.deletionScheduledFor).toBeNull();
    // Cancelling twice is harmless.
    expect((await request(app).delete('/v1/privacy/deletion').set(auth)).body).toEqual({
      status: 'none',
    });
    const actions = (await PrivacyAudit.find().sort({ at: 1 }).lean()).map((a) => a.action);
    expect(actions).toEqual(['deletion_requested', 'deletion_cancelled']);
  });

  it('locks out repeated wrong passwords like sign-in does', async () => {
    const user = await signUp();
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/v1/privacy/deletion')
        .set(user.auth)
        .send({ password: `wrong ${i}` })
        .expect(400);
    }
    const locked = await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .send({ password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(await AccountDeletion.countDocuments()).toBe(0);
  });

  it('uses an emailed code for Google-only accounts', async () => {
    const idToken = await google.sign({ sub: 'g-123', email: 'meera@example.com' });
    const created = await request(app)
      .post('/v1/auth/google')
      .send({ idToken, dob: ADULT_DOB, consents: CURRENT_CONSENTS });
    expect(created.status).toBe(201);
    const auth = bearer(created.body.accessToken as string);

    const noCode = await request(app).post('/v1/privacy/deletion').set(auth).send({});
    expect(noCode.status).toBe(400);
    expect(noCode.body.errors[0].path).toBe('body.code');
    const sent = await request(app).post('/v1/privacy/deletion/code').set(auth);
    expect(sent.status).toBe(202);
    expect(sent.body.expiresAt).toEqual(expect.any(String));
    const code = outbox.lastCode('meera@example.com', 'delete_account_code');
    const bad = await request(app)
      .post('/v1/privacy/deletion')
      .set(auth)
      .send({ code: code === '000000' ? '111111' : '000000' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_CODE');
    const ok = await request(app).post('/v1/privacy/deletion').set(auth).send({ code });
    expect(ok.status).toBe(202);
    expect(ok.body.status).toBe('scheduled');
  });

  it('only ever touches the caller’s own account', async () => {
    const asha = await signUp();
    const ravi = await signUp('ravi@example.com');
    await request(app)
      .post('/v1/privacy/deletion')
      .set(asha.auth)
      .send({ password: PASSWORD })
      .expect(202);
    expect((await request(app).get('/v1/privacy/deletion').set(ravi.auth)).body).toEqual({
      status: 'none',
    });
    // Ravi "cancelling" does nothing to Asha's schedule.
    await request(app).delete('/v1/privacy/deletion').set(ravi.auth).expect(200);
    expect(await AccountDeletion.countDocuments({ userId: asha.userId })).toBe(1);
  });
});

describe('public deletion request (no app needed)', () => {
  const tokenFrom = (to: string) => {
    const link = sentTo(to, 'deletion_link').at(-1);
    if (!link || !('url' in link.data)) throw new Error('no deletion link email');
    const url = new URL(link.data.url);
    expect(url.origin + url.pathname).toBe('https://nutrix.test/delete-account/confirm');
    return url.searchParams.get('token')!;
  };

  it('answers the same for unknown addresses and emails a single-use link to real ones', async () => {
    const user = await signUp();
    const unknown = await request(app)
      .post('/v1/public/deletion-requests')
      .send({ email: 'nobody@example.com' });
    const known = await request(app)
      .post('/v1/public/deletion-requests')
      .send({ email: '  ASHA@example.com ' });
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(outbox.sent.filter((m) => m.to === 'nobody@example.com')).toHaveLength(0);

    const token = tokenFrom(user.email);
    expect(await DeletionLink.countDocuments({ tokenHash: token })).toBe(0); // stored hashed
    const confirm = await request(app).post('/v1/public/deletion-requests/confirm').send({ token });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(202);
    expect(confirm.body.status).toBe('scheduled');
    expect(sentTo(user.email, 'deletion_scheduled')).toHaveLength(1);
    await request(app).get('/v1/me').set(user.auth).expect(401);
    expect((await AccountDeletion.findOne().lean())?.via).toBe('web_link');

    const reused = await request(app).post('/v1/public/deletion-requests/confirm').send({ token });
    expect(reused.status).toBe(400);
    expect(reused.body.code).toBe('INVALID_LINK');
    const forged = await request(app)
      .post('/v1/public/deletion-requests/confirm')
      .send({ token: 'A'.repeat(43) });
    expect(forged.body.code).toBe('INVALID_LINK');
  });

  it('expires links after 24 hours and sends at most 3 a day per account', async () => {
    const user = await signUp();
    for (let i = 0; i < 4; i++) {
      await request(app)
        .post('/v1/public/deletion-requests')
        .send({ email: user.email })
        .expect(202);
    }
    expect(sentTo(user.email, 'deletion_link')).toHaveLength(3);
    const token = tokenFrom(user.email);
    clockOffsetMs = 25 * 3_600_000;
    const sentBefore = outbox.sent;
    rebuild();
    outbox.sent.push(...sentBefore);
    const expired = await request(app).post('/v1/public/deletion-requests/confirm').send({ token });
    expect(expired.status).toBe(400);
    expect(expired.body.code).toBe('INVALID_LINK');
    expect(await AccountDeletion.countDocuments()).toBe(0);
  });

  it('rate-limits requests by IP', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/v1/public/deletion-requests')
        .send({ email: `p${i}@example.com` })
        .expect(202);
    }
    const limited = await request(app)
      .post('/v1/public/deletion-requests')
      .send({ email: 'p9@example.com' });
    expect(limited.status).toBe(429);
    const invalid = await request(app).post('/v1/public/deletion-requests').send({ email: 'nope' });
    expect([400, 429]).toContain(invalid.status);
  });
});

describe('erasure job', () => {
  it('erases everything after the grace period, crypto-shreds and keeps only a hashed record', async () => {
    const user = await richUser();
    const keep = await richUser('ravi@example.com');
    expect(Object.keys(await countFor(user.userId)).length).toBeGreaterThan(15);
    await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .send({ password: PASSWORD })
      .expect(202);

    // Not yet due.
    expect(await services.privacy.runErasure()).toEqual({ erased: 0, failed: 0 });
    expect(await User.countDocuments({ _id: user.userId })).toBe(1);

    clockOffsetMs = 31 * 86_400_000;
    rebuild();
    // Cancelling is still possible right up to the run (but not here: we let it happen).
    expect(await services.privacy.runErasure()).toEqual({ erased: 1, failed: 0 });

    expect(await countFor(user.userId)).toEqual({});
    expect(await User.countDocuments({ _id: user.userId })).toBe(0);
    expect(await AccountDeletion.countDocuments()).toBe(0);
    expect(
      await db
        .collection('user_keys')
        .countDocuments({ userId: new mongoose.Types.ObjectId(user.userId) }),
    ).toBe(0);

    const records = await DeletionRecord.find().lean();
    expect(records).toHaveLength(1);
    expect(records[0]?.erasedAt).toBeInstanceOf(Date);
    const recordText = JSON.stringify(records);
    expect(recordText).not.toContain(user.userId);
    expect(recordText).not.toContain('asha');
    const auditText = JSON.stringify(await PrivacyAudit.find().lean());
    expect(auditText).not.toContain(user.userId);
    expect((await PrivacyAudit.find().lean()).map((a) => a.action)).toContain('erased');
    expect(sentTo(user.email, 'account_erased')).toHaveLength(1);

    // The other user is untouched.
    expect(Object.keys(await countFor(keep.userId)).length).toBeGreaterThan(15);
    await request(app)
      .post('/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(401);
    // The address can be used for a new account.
    await signUp(user.email);
    // Nothing left to do on the next run.
    expect(await services.privacy.runErasure()).toEqual({ erased: 0, failed: 0 });
  });

  it('finishes an erasure that stopped half-way, and refuses to cancel once it has started', async () => {
    const user = await richUser();
    await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .send({ password: PASSWORD })
      .expect(202);
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
    const auth = bearer(login.body.accessToken as string);

    // Simulate a crash after the claim and some deletions.
    await AccountDeletion.updateOne(
      {},
      { $set: { startedAt: new Date(), scheduledFor: new Date() } },
    );
    await db
      .collection('profiles')
      .deleteMany({ userId: new mongoose.Types.ObjectId(user.userId) });
    const cancel = await request(app).delete('/v1/privacy/deletion').set(auth);
    expect(cancel.status).toBe(409);

    expect(await services.privacy.runErasure()).toEqual({ erased: 1, failed: 0 });
    expect(await countFor(user.userId)).toEqual({});
    expect(await User.countDocuments()).toBe(0);
  });

  it('completes when the user document was already removed by a crashed run', async () => {
    const user = await richUser();
    await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .send({ password: PASSWORD })
      .expect(202);
    await AccountDeletion.updateOne({}, { $set: { scheduledFor: new Date(Date.now() - 1000) } });
    await User.deleteOne({ _id: user.userId });
    expect(await services.privacy.runErasure()).toEqual({ erased: 1, failed: 0 });
    expect(await countFor(user.userId)).toEqual({});
    expect(await DeletionRecord.findOne().lean()).toMatchObject({ emailHash: 'unavailable' });
    expect(await IdempotencyRecord.countDocuments({ userId: user.userId })).toBe(0);
  });
});

describe('public content for the website', () => {
  it('lists every published page for the sitemap, and recipes with pagination', async () => {
    const res = await request(app).get('/v1/public/sitemap');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/public/);
    expect(res.body.exercises.length).toBeGreaterThan(50);
    expect(res.body.foods.length).toBeGreaterThan(200);
    expect(res.body.recipes.length).toBeGreaterThan(150);
    expect(res.body.foods[0]).toEqual({
      slug: expect.any(String),
      name: { en: expect.any(String), hi: expect.anything() },
      updatedAt: expect.any(String),
    });

    const page = await request(app).get('/v1/public/recipes?limit=5');
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(5);
    expect(page.body.items.every((i: { kind: string }) => i.kind === 'recipe')).toBe(true);
    expect(page.body.total).toBe(res.body.recipes.length);
    const next = await request(app).get(
      `/v1/public/recipes?limit=5&cursor=${page.body.nextCursor}`,
    );
    expect(next.body.items[0].slug).not.toBe(page.body.items[0].slug);
  });
});
