import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { ageOn } from '../../src/engine/age.js';
import { computeTargets } from '../../src/engine/targets.js';
import { Consent } from '../../src/modules/consents/consent.model.js';
import { HealthProfile } from '../../src/modules/health/health-profile.model.js';
import { Profile } from '../../src/modules/profile/profile.model.js';
import { UserKey } from '../../src/modules/security/user-key.model.js';
import { TargetsRecord } from '../../src/modules/targets/targets.model.js';
import { User } from '../../src/modules/users/user.model.js';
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

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;

const MODELS = [
  User,
  Consent,
  Profile,
  UserKey,
  HealthProfile,
  TargetsRecord,
] as unknown as mongoose.Model<object>[];

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_targets_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of [
    '20261222000000-system-config-baseline.js',
    '20261223000000-auth-onboarding.js',
    '20261223100000-fitness-targets.js',
  ]) {
    await (await loadMigration(file)).up(db);
  }
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of MODELS) await model.deleteMany({});
  const services = buildServices(testServicesEnv(), silentLogger, testAdapters());
  app = buildTestApp({ services, env: { BODY_LIMIT: '100kb' } });
});

const STEPS = {
  basics: { displayName: 'Asha', sexForCalc: 'female' },
  body: { heightCm: 162, currentWeightKg: 68 },
  goal: { goal: 'weight_loss', targetWeightKg: 60 },
  activity: { activityLevel: 'light', experience: 'beginner' },
  workout: { location: 'home', daysPerWeek: 3, sessionMinutes: 30, equipment: ['yoga_mat'] },
  diet: { type: 'vegetarian', mealsPerDay: 4, budget: 'medium' },
};

const HEALTHY_ANSWERS = {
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
  pregnancy: 'none',
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function signUp(email = 'asha@example.com') {
  const res = await request(app)
    .post('/v1/auth/register')
    .send({ email, password: 'correct horse battery', dob: ADULT_DOB, consents: CURRENT_CONSENTS });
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

async function grantHealthConsent(auth: Record<string, string>, granted = true) {
  await request(app)
    .put('/v1/privacy/consents/health_data_processing')
    .set(auth)
    .send({ granted, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion })
    .expect(200);
}

const ageNow = () => ageOn(new Date(`${ADULT_DOB}T00:00:00Z`), new Date());

describe('migration 20261223100000-fitness-targets', () => {
  it('model indexes match the migrations exactly', async () => {
    for (const model of [TargetsRecord, HealthProfile] as unknown as mongoose.Model<object>[]) {
      const diff = await model.diffIndexes();
      expect({ model: model.modelName, ...diff }).toEqual({
        model: model.modelName,
        toDrop: [],
        toCreate: [],
      });
    }
  });

  it('rejects plaintext constraint tags and unencrypted assessments', async () => {
    const base = { userId: new mongoose.Types.ObjectId(), answersEnc: 'v1.a.b.c' };
    await expect(
      db.collection('health_profiles').insertOne({ ...base, constraintTags: ['no_deficit'] }),
    ).rejects.toThrow(/validation/i);
    await expect(
      db
        .collection('health_profiles')
        .insertOne({ ...base, assessmentEnc: '{"riskLevel":"high"}' }),
    ).rejects.toThrow(/validation/i);
  });

  it('down refuses to drop targets that hold data, and is idempotent when re-run up', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    const migration = await loadMigration('20261223100000-fitness-targets.js');
    await expect(migration.down(db)).rejects.toThrow(/refusing to drop/);
    await migration.up(db);
  });
});

describe('targets lifecycle', () => {
  it('is unavailable until onboarding is complete', async () => {
    const { auth } = await signUp();
    const res = await request(app).get('/v1/targets/current').set(auth);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ONBOARDING_INCOMPLETE');
    expect((await request(app).get('/v1/targets/current')).status).toBe(401);
  });

  it('computes targets when onboarding completes, matching the engine', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    expect(await TargetsRecord.countDocuments()).toBe(1);

    const res = await request(app).get('/v1/targets/current').set(auth);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const expected = computeTargets({
      sex: 'female',
      ageYears: ageNow(),
      heightCm: 162,
      weightKg: 68,
      targetWeightKg: 60,
      goal: 'weight_loss',
      activityLevel: 'light',
      experience: 'beginner',
      sessionsPerWeek: 3,
      sessionMinutes: 30,
    });
    expect(res.body).toMatchObject({
      reason: 'onboarding',
      engineVersion: '1.0.0',
      energy: expected.energy,
      macros: expected.macros,
      waterMl: expected.waterMl,
      training: expected.training,
      safety: {
        riskLevel: 'unassessed',
        requiresClearance: false,
        healthQuestionnaireAnswered: false,
      },
    });
    expect(res.body.notes.map((n: { code: string }) => n.code)).toEqual(expected.notes);
    expect(res.body.notes[0].message).toMatch(/deficit/);

    // Reading again doesn't add history rows when nothing changed.
    await request(app).get('/v1/targets/current').set(auth).expect(200);
    expect(await TargetsRecord.countDocuments()).toBe(1);
  });

  it('localises notes in Hindi', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    const res = await request(app)
      .get('/v1/targets/current')
      .set(auth)
      .set('Accept-Language', 'hi');
    expect(res.body.notes[0].message).toMatch(/कैलोरी/);
  });

  it('recalculates on profile changes that affect targets, with reasons and history', async () => {
    const { auth } = await signUp();
    await onboard(auth);

    // Diet changes don't affect targets.
    await request(app)
      .patch('/v1/profile')
      .set(auth)
      .send({ diet: { ...STEPS.diet, mealsPerDay: 5 } })
      .expect(200);
    expect(await TargetsRecord.countDocuments()).toBe(1);

    await request(app)
      .patch('/v1/profile')
      .set(auth)
      .send({ body: { heightCm: 162, currentWeightKg: 66, waistCm: 82 } })
      .expect(200);
    await request(app)
      .patch('/v1/onboarding/steps/goal')
      .set(auth)
      .send({ goal: 'general_fitness' })
      .expect(200);

    const current = await request(app).get('/v1/targets/current').set(auth);
    expect(current.body).toMatchObject({
      reason: 'goal_change',
      inputs: { goal: 'general_fitness', weightKg: 66, waistCm: 82 },
      indicators: { waistCm: 82, waistRisk: 'increased' },
    });
    expect(current.body.inputs).not.toHaveProperty('targetWeightKg');
    expect(current.body.energy.adjustment).toBeGreaterThanOrEqual(0);

    const page1 = await request(app).get('/v1/targets/history?limit=2').set(auth);
    expect(page1.body.items.map((i: { reason: string }) => i.reason)).toEqual([
      'goal_change',
      'profile_update',
    ]);
    expect(page1.body.nextCursor).toEqual(expect.any(String));
    const page2 = await request(app)
      .get(`/v1/targets/history?limit=2&cursor=${page1.body.nextCursor}`)
      .set(auth);
    expect(page2.body.items.map((i: { reason: string }) => i.reason)).toEqual(['onboarding']);
    expect(page2.body.nextCursor).toBeNull();

    expect((await request(app).get('/v1/targets/history?cursor=bad').set(auth)).status).toBe(400);
    expect((await request(app).get('/v1/targets/history?limit=500').set(auth)).status).toBe(400);
  });

  it('keeps one user from seeing another user’s targets', async () => {
    const a = await signUp('a@example.com');
    await onboard(a.auth);
    const b = await signUp('b@example.com');
    expect((await request(app).get('/v1/targets/current').set(b.auth)).status).toBe(409);
    const history = await request(app).get('/v1/targets/history').set(b.auth);
    expect(history.body).toEqual({ items: [], nextCursor: null });
  });
});

describe('safety rules in validation', () => {
  it('blocks weight loss when underweight and targets below a healthy BMI', async () => {
    const { auth } = await signUp();
    await request(app)
      .patch('/v1/onboarding/steps/body')
      .set(auth)
      .send({ heightCm: 165, currentWeightKg: 48 })
      .expect(200);
    const loss = await request(app)
      .patch('/v1/onboarding/steps/goal')
      .set(auth)
      .send({ goal: 'weight_loss', targetWeightKg: 46 });
    expect(loss.status).toBe(400);
    expect(loss.body.errors.map((e: { path: string }) => e.path)).toEqual(
      expect.arrayContaining(['body.goal.goal', 'body.goal.targetWeightKg']),
    );

    await request(app)
      .patch('/v1/onboarding/steps/goal')
      .set(auth)
      .send({ goal: 'weight_gain', targetWeightKg: 55 })
      .expect(200);
    // Lowering body weight is checked against the saved goal too.
    const tooLow = await request(app)
      .patch('/v1/profile')
      .set(auth)
      .send({ goal: { goal: 'fat_loss', targetWeightKg: 45 } });
    expect(tooLow.status).toBe(400);
    expect(tooLow.body.errors).toEqual(
      expect.arrayContaining([
        { path: 'body.goal.goal', message: expect.stringMatching(/BMI is below 18.5/) },
        { path: 'body.goal.targetWeightKg', message: expect.stringMatching(/minimum is 51 kg/) },
      ]),
    );
  });
});

describe('health screening and targets', () => {
  it('screens answers, stores the assessment encrypted, and adapts targets', async () => {
    const { auth, userId } = await signUp();
    await onboard(auth);
    await grantHealthConsent(auth);

    const saved = await request(app)
      .put('/v1/health-profile')
      .set(auth)
      .send({ ...HEALTHY_ANSWERS, conditions: ['eating_disorder_history'] });
    expect(saved.status).toBe(200);
    expect(saved.body.assessment).toMatchObject({
      riskLevel: 'high',
      requiresClearance: false,
      constraintTags: ['hide_calorie_numbers', 'no_deficit'],
      referrals: [{ code: 'mental_health', message: expect.stringMatching(/14416/) }],
    });

    const raw = await db
      .collection('health_profiles')
      .findOne({ userId: new mongoose.Types.ObjectId(userId) });
    expect(raw).toMatchObject({
      riskLevel: 'high',
      requiresClearance: false,
      assessorVersion: '1.0.0',
    });
    expect(raw?.assessmentEnc).toMatch(/^v1\./);
    expect(JSON.stringify(raw)).not.toMatch(/hide_calorie|no_deficit|eating/);

    const current = await request(app).get('/v1/targets/current').set(auth);
    expect(current.body).toMatchObject({
      reason: 'health_update',
      display: { showCalorieNumbers: false },
      energy: { adjustment: 0 },
      safety: { riskLevel: 'high', healthQuestionnaireAnswered: true },
    });
    expect(current.body.notes.map((n: { code: string }) => n.code)).toContain(
      'deficit_removed_for_safety',
    );
  });

  it('keeps intensity low until doctor clearance is attested', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    await grantHealthConsent(auth);
    const flagged = {
      ...HEALTHY_ANSWERS,
      readiness: { ...HEALTHY_ANSWERS.readiness, chest_pain: true },
    };

    const before = await request(app).put('/v1/health-profile').set(auth).send(flagged);
    expect(before.body.assessment).toMatchObject({
      requiresClearance: true,
      clearanceMessage: expect.any(String),
    });
    let t = await request(app).get('/v1/targets/current').set(auth);
    expect(t.body.training.intensityCap).toBe('low');
    expect(t.body.safety.requiresClearance).toBe(true);

    await request(app)
      .put('/v1/health-profile')
      .set(auth)
      .send({ ...flagged, doctorClearance: true })
      .expect(200);
    t = await request(app).get('/v1/targets/current').set(auth);
    expect(t.body.training.intensityCap).toBe('moderate');
    expect(t.body.safety.requiresClearance).toBe(false);
  });

  it('assesses answers saved before Phase 3 on first read', async () => {
    const { auth, userId } = await signUp();
    await onboard(auth);
    await grantHealthConsent(auth);
    await request(app)
      .put('/v1/health-profile')
      .set(auth)
      .send({ ...HEALTHY_ANSWERS, injuries: [{ area: 'knee', current: true }] })
      .expect(200);
    // Simulate a Phase 2 document: no assessment yet.
    await db.collection('health_profiles').updateOne(
      { userId: new mongoose.Types.ObjectId(userId) },
      {
        $set: { riskLevel: 'unassessed' },
        $unset: { assessmentEnc: '', assessorVersion: '', assessedAt: '' },
      },
    );
    const read = await request(app).get('/v1/health-profile').set(auth);
    expect(read.body.assessment.constraintTags).toEqual([
      'no_deep_loaded_knee_flexion',
      'no_high_impact',
      'no_jumping',
    ]);
    const raw = await HealthProfile.findOne().lean();
    expect(raw).toMatchObject({ riskLevel: 'moderate', assessorVersion: '1.0.0' });
  });

  it('erases health-influenced targets when health consent is withdrawn', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    await grantHealthConsent(auth);
    await request(app)
      .put('/v1/health-profile')
      .set(auth)
      .send({ ...HEALTHY_ANSWERS, pregnancy: 'pregnant' })
      .expect(200);
    expect(await TargetsRecord.countDocuments({ healthInfluenced: true })).toBe(1);

    await grantHealthConsent(auth, false);
    expect(await HealthProfile.countDocuments()).toBe(0);
    expect(await TargetsRecord.countDocuments({ healthInfluenced: true })).toBe(0);
    const current = await request(app).get('/v1/targets/current').set(auth);
    expect(current.body).toMatchObject({
      reason: 'onboarding',
      safety: { riskLevel: 'unassessed', healthQuestionnaireAnswered: false },
    });
    expect(await TargetsRecord.countDocuments()).toBe(1);
  });
});

describe('what-if preview', () => {
  it('computes changes without saving anything', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    const res = await request(app)
      .post('/v1/targets/preview')
      .set(auth)
      .send({ body: { currentWeightKg: 64 }, activity: { activityLevel: 'moderate' } });
    expect(res.status).toBe(200);
    expect(res.body.inputs).toMatchObject({
      weightKg: 64,
      activityLevel: 'moderate',
      heightCm: 162,
    });
    expect(res.body.current.reason).toBe('onboarding');
    expect(res.body.changes.calories).toBe(
      res.body.targets.energy.calories - res.body.current.energy.calories,
    );
    expect(await TargetsRecord.countDocuments()).toBe(1);

    const cleared = await request(app)
      .post('/v1/targets/preview')
      .set(auth)
      .send({ goal: { goal: 'strength', targetWeightKg: null } });
    expect(cleared.body.inputs).not.toHaveProperty('targetWeightKg');
    expect(cleared.body.targets.goalEstimate).toBeNull();
  });

  it('applies validation and safety rules to the preview', async () => {
    const { auth } = await signUp();
    await onboard(auth);
    expect(
      (
        await request(app)
          .post('/v1/targets/preview')
          .set(auth)
          .send({ body: { heightCm: 90 } })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).post('/v1/targets/preview').set(auth).send({ diet: {} })).status,
    ).toBe(400);
    const unsafe = await request(app)
      .post('/v1/targets/preview')
      .set(auth)
      .send({ goal: { targetWeightKg: 40 } });
    expect(unsafe.status).toBe(400);
    expect(unsafe.body.errors[0].path).toBe('body.goal.targetWeightKg');
  });

  it('works before onboarding is complete once the needed steps exist', async () => {
    const { auth } = await signUp();
    const missing = await request(app).post('/v1/targets/preview').set(auth).send({});
    expect(missing.status).toBe(409);
    expect(missing.body.errors.map((e: { path: string }) => e.path)).toEqual([
      'basics',
      'body',
      'goal',
      'activity',
      'workout',
    ]);
    const { diet: _diet, ...needed } = STEPS;
    for (const [step, data] of Object.entries(needed)) {
      await request(app).patch(`/v1/onboarding/steps/${step}`).set(auth).send(data).expect(200);
    }
    const res = await request(app).post('/v1/targets/preview').set(auth).send({});
    expect(res.status).toBe(200);
    expect(res.body.current).toBeNull();
    expect(res.body.changes).toBeNull();
  });
});
