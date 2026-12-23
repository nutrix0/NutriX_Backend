import path from 'node:path';
import type { Express } from 'express';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { Db } from 'mongodb';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { AuthCode } from '../../src/modules/auth/auth-code.model.js';
import { Session } from '../../src/modules/auth/session.model.js';
import { Consent } from '../../src/modules/consents/consent.model.js';
import { HealthProfile } from '../../src/modules/health/health-profile.model.js';
import { Profile } from '../../src/modules/profile/profile.model.js';
import { UserKey } from '../../src/modules/security/user-key.model.js';
import { User } from '../../src/modules/users/user.model.js';
import {
  ADULT_DOB,
  CapturingOutbox,
  CURRENT_CONSENTS,
  fakeGoogle,
  MemoryLoginThrottle,
  MemoryRevocationList,
  testServicesEnv,
} from '../helpers/auth-fixtures.js';
import { MemoryAiCounterStore } from '../support/ai.js';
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
let outbox: CapturingOutbox;
let revocations: MemoryRevocationList;
let google: Awaited<ReturnType<typeof fakeGoogle>>;

const PASSWORD = 'correct horse battery';

const MODELS = [
  User,
  Session,
  AuthCode,
  Consent,
  Profile,
  UserKey,
  HealthProfile,
] as unknown as mongoose.Model<object>[];

beforeAll(async () => {
  // Registration uses a transaction, which needs a replica set.
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_auth_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  await (await loadMigration('20261222000000-system-config-baseline.js')).up(db);
  await (await loadMigration('20261223000000-auth-onboarding.js')).up(db);
  await (await loadMigration('20261223100000-fitness-targets.js')).up(db);
  google = await fakeGoogle();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of MODELS) {
    await model.deleteMany({});
  }
  outbox = new CapturingOutbox();
  revocations = new MemoryRevocationList();
  const services = buildServices(testServicesEnv(), silentLogger, {
    revocations,
    throttle: new MemoryLoginThrottle(),
    outbox,
    google: google.verifier,
    aiCounters: new MemoryAiCounterStore(),
  });
  app = buildTestApp({ services, env: { BODY_LIMIT: '100kb' } });
});

async function register(email = 'asha@example.com', extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/v1/auth/register')
    .send({ email, password: PASSWORD, dob: ADULT_DOB, consents: CURRENT_CONSENTS, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    accessToken: string;
    refreshToken: string;
    user: { id: string; email: string; emailVerified: boolean };
  };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('migrations and models', () => {
  it('model indexes match the migration exactly', async () => {
    for (const model of MODELS) {
      const diff = await model.diffIndexes();
      expect({ model: model.modelName, ...diff }).toEqual({
        model: model.modelName,
        toDrop: [],
        toCreate: [],
      });
    }
  });

  it('rejects plaintext health answers at the database level', async () => {
    await expect(
      db.collection('health_profiles').insertOne({
        userId: new mongoose.Types.ObjectId(),
        answersEnc: 'v1.x.y.z',
        answers: { conditions: ['pcos'] },
      }),
    ).rejects.toThrow(/validation/i);
  });

  it('down refuses to drop collections holding data', async () => {
    await register();
    const migration = await loadMigration('20261223000000-auth-onboarding.js');
    await expect(migration.down(db)).rejects.toThrow(/refusing to drop/);
  });
});

describe('registration', () => {
  it('creates the account, consents and profile, signs in, and emails a code', async () => {
    const body = await register('Asha@Example.com ');
    expect(body.user).toMatchObject({ email: 'asha@example.com', emailVerified: false });
    expect(body).not.toHaveProperty('user.passwordHash');

    const user = await User.findById(body.user.id).select('+passwordHash').lean();
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await Consent.countDocuments({ userId: user?._id, granted: true })).toBe(2);
    expect(await Profile.countDocuments({ userId: user?._id })).toBe(1);
    expect(outbox.sent).toHaveLength(1);
    expect(outbox.lastCode('asha@example.com', 'verify_email')).toMatch(/^\d{6}$/);

    const stored = await AuthCode.findOne({ userId: user?._id }).lean();
    expect(stored?.codeHash).not.toContain(outbox.lastCode('asha@example.com', 'verify_email'));
  });

  it('returns no-store caching on auth responses', async () => {
    const res = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'x@example.com', password: 'nope' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([
    ['short password', { password: 'abc' }, 'body.password'],
    ['common password', { password: 'password123' }, 'body.password'],
    [
      'password equal to email',
      { email: 'longname@example.com', password: 'longname@example.com' },
      'body.password',
    ],
    ['invalid email', { email: 'not-an-email' }, 'body.email'],
    ['impossible date', { dob: '1995-02-30' }, 'body.dob'],
    ['missing consents', { consents: undefined }, 'body.consents'],
  ])('rejects %s', async (_name, override, errorPath) => {
    const res = await request(app)
      .post('/v1/auth/register')
      .send({
        email: 'a@example.com',
        password: PASSWORD,
        dob: ADULT_DOB,
        consents: CURRENT_CONSENTS,
        ...override,
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors.map((e: { path: string }) => e.path)).toContain(errorPath);
  });

  it('turns away people under 18 without storing anything', async () => {
    const year = new Date().getUTCFullYear() - 17;
    const res = await request(app)
      .post('/v1/auth/register')
      .send({
        email: 'teen@example.com',
        password: PASSWORD,
        dob: `${year}-01-01`,
        consents: CURRENT_CONSENTS,
      });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('AGE_RESTRICTED');
    expect(await User.countDocuments()).toBe(0);
  });

  it('requires the current notice versions', async () => {
    const res = await request(app)
      .post('/v1/auth/register')
      .send({
        email: 'a@example.com',
        password: PASSWORD,
        dob: ADULT_DOB,
        consents: { ...CURRENT_CONSENTS, termsVersion: '2020-01-01' },
      });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOTICE_VERSION_MISMATCH');
  });

  it('rejects a second account with the same email', async () => {
    await register();
    const res = await request(app).post('/v1/auth/register').send({
      email: 'ASHA@example.com',
      password: PASSWORD,
      dob: ADULT_DOB,
      consents: CURRENT_CONSENTS,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EMAIL_ALREADY_REGISTERED');
  });
});

describe('login and tokens', () => {
  it('signs in and authenticates requests', async () => {
    await register();
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'asha@example.com', password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.created).toBe(false);

    const me = await request(app).get('/v1/me').set(bearer(login.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: 'asha@example.com', role: 'user', hasPassword: true });
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    await register();
    const wrong = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'asha@example.com', password: 'wrong pass 1' });
    const unknown = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'wrong pass 1' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.detail).toBe(unknown.body.detail);
  });

  it('locks the account after repeated failures', async () => {
    await register();
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/v1/auth/login')
        .send({ email: 'asha@example.com', password: `wrong pass ${i}` });
    }
    const locked = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'asha@example.com', password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('TOO_MANY_ATTEMPTS');
    expect(locked.headers['retry-after']).toBeDefined();
  });

  it('distinguishes missing, malformed and invalid tokens', async () => {
    const none = await request(app).get('/v1/me');
    expect(none.status).toBe(401);
    expect(none.body.code).toBe('UNAUTHORIZED');
    expect(none.headers['www-authenticate']).toBe('Bearer');

    const bad = await request(app).get('/v1/me').set(bearer('abc.def.ghi'));
    expect(bad.body.code).toBe('INVALID_TOKEN');
  });

  it('rotates refresh tokens and revokes the session when an old one is reused', async () => {
    const { refreshToken, accessToken } = await register();

    const first = await request(app).post('/v1/auth/refresh').send({ refreshToken });
    expect(first.status).toBe(200);
    expect(first.body.refreshToken).not.toBe(refreshToken);

    // The old token is presented again: treat as theft.
    const reuse = await request(app).post('/v1/auth/refresh').send({ refreshToken });
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('INVALID_REFRESH_TOKEN');

    // Every token of that session is now dead, including the newest one and the access token.
    const after = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: first.body.refreshToken });
    expect(after.status).toBe(401);
    expect((await request(app).get('/v1/me').set(bearer(accessToken))).status).toBe(401);
    expect(await Session.countDocuments({ revokeReason: 'token_reuse' })).toBe(1);
  });

  it('logout ends the session immediately', async () => {
    const { refreshToken, accessToken } = await register();
    expect((await request(app).post('/v1/auth/logout').send({ refreshToken })).status).toBe(204);
    expect((await request(app).get('/v1/me').set(bearer(accessToken))).status).toBe(401);
    expect((await request(app).post('/v1/auth/refresh').send({ refreshToken })).status).toBe(401);
  });

  it('lists sessions and signs out one device or all', async () => {
    const a = await register();
    const b = await request(app)
      .post('/v1/auth/login')
      .send({
        email: 'asha@example.com',
        password: PASSWORD,
        device: { platform: 'android', model: 'Pixel 9', appVersion: '1.0.0' },
      });

    const list = await request(app).get('/v1/auth/sessions').set(bearer(a.accessToken));
    expect(list.body.sessions).toHaveLength(2);
    const other = list.body.sessions.find((s: { current: boolean }) => !s.current);
    expect(other.device).toMatchObject({ platform: 'android', model: 'Pixel 9' });

    expect(
      (await request(app).delete(`/v1/auth/sessions/${other.id}`).set(bearer(a.accessToken)))
        .status,
    ).toBe(204);
    expect((await request(app).get('/v1/me').set(bearer(b.body.accessToken))).status).toBe(401);
    expect(
      (await request(app).delete(`/v1/auth/sessions/${other.id}`).set(bearer(a.accessToken)))
        .status,
    ).toBe(404);

    const all = await request(app).post('/v1/auth/logout-all').set(bearer(a.accessToken));
    expect(all.body).toEqual({ revokedSessions: 1 });
    expect((await request(app).get('/v1/me').set(bearer(a.accessToken))).status).toBe(401);
  });
});

describe('email verification', () => {
  it('verifies with the emailed code', async () => {
    const { accessToken } = await register();
    const wrong = await request(app)
      .post('/v1/auth/email/verify/confirm')
      .set(bearer(accessToken))
      .send({ code: '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_CODE');

    const code = outbox.lastCode('asha@example.com', 'verify_email');
    const ok = await request(app)
      .post('/v1/auth/email/verify/confirm')
      .set(bearer(accessToken))
      .send({ code });
    expect(ok.status).toBe(200);
    expect(ok.body.emailVerified).toBe(true);

    const again = await request(app).post('/v1/auth/email/verify/request').set(bearer(accessToken));
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ alreadyVerified: true });
  });

  it('enforces a resend cooldown', async () => {
    const { accessToken } = await register();
    const res = await request(app).post('/v1/auth/email/verify/request').set(bearer(accessToken));
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('kills a code after too many wrong guesses', async () => {
    const { accessToken } = await register();
    const code = outbox.lastCode('asha@example.com', 'verify_email');
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/v1/auth/email/verify/confirm')
        .set(bearer(accessToken))
        .send({ code: '111111' });
    }
    const res = await request(app)
      .post('/v1/auth/email/verify/confirm')
      .set(bearer(accessToken))
      .send({ code });
    expect(res.body.code).toBe('INVALID_CODE');
  });
});

describe('password reset and change', () => {
  it('never reveals whether an email exists', async () => {
    const res = await request(app)
      .post('/v1/auth/password/forgot')
      .send({ email: 'nobody@example.com' });
    expect(res.status).toBe(202);
    expect(outbox.sent).toHaveLength(0);
  });

  it('resets with the emailed code and signs out every device', async () => {
    const { refreshToken, accessToken } = await register();
    await request(app)
      .post('/v1/auth/password/forgot')
      .send({ email: 'asha@example.com' })
      .expect(202);
    const code = outbox.lastCode('asha@example.com', 'reset_password');

    const bad = await request(app)
      .post('/v1/auth/password/reset')
      .send({
        email: 'asha@example.com',
        code: code === '123456' ? '654321' : '123456',
        newPassword: 'a whole new phrase',
      });
    expect(bad.body.code).toBe('INVALID_CODE');

    await request(app)
      .post('/v1/auth/password/reset')
      .send({ email: 'asha@example.com', code, newPassword: 'a whole new phrase' })
      .expect(204);

    expect((await request(app).get('/v1/me').set(bearer(accessToken))).status).toBe(401);
    expect((await request(app).post('/v1/auth/refresh').send({ refreshToken })).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/v1/auth/login')
          .send({ email: 'asha@example.com', password: PASSWORD })
      ).status,
    ).toBe(401);
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'asha@example.com', password: 'a whole new phrase' });
    expect(login.status).toBe(200);
    // Proving control of the inbox also verifies the email.
    expect(login.body.user.emailVerified).toBe(true);
    expect(outbox.sent.at(-1)?.template).toBe('password_changed');
  });

  it('changes the password and keeps only the current device signed in', async () => {
    const a = await register();
    const b = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'asha@example.com', password: PASSWORD });

    const wrong = await request(app)
      .post('/v1/auth/password/change')
      .set(bearer(a.accessToken))
      .send({ currentPassword: 'not it at all', newPassword: 'another good phrase' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');

    const ok = await request(app)
      .post('/v1/auth/password/change')
      .set(bearer(a.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: 'another good phrase' });
    expect(ok.body).toEqual({ otherSessionsRevoked: 1 });
    expect((await request(app).get('/v1/me').set(bearer(a.accessToken))).status).toBe(200);
    expect((await request(app).get('/v1/me').set(bearer(b.body.accessToken))).status).toBe(401);
  });
});

describe('Google sign-in', () => {
  it('asks for dob and consents before creating an account, then signs in', async () => {
    const idToken = await google.sign({ sub: 'g-123', email: 'ravi@gmail.com' });
    const needsMore = await request(app).post('/v1/auth/google').send({ idToken });
    expect(needsMore.status).toBe(400);
    expect(needsMore.body.errors.map((e: { path: string }) => e.path)).toEqual([
      'body.dob',
      'body.consents',
    ]);

    const created = await request(app)
      .post('/v1/auth/google')
      .send({ idToken, dob: ADULT_DOB, consents: CURRENT_CONSENTS });
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({
      email: 'ravi@gmail.com',
      emailVerified: true,
      hasPassword: false,
    });

    const again = await request(app)
      .post('/v1/auth/google')
      .send({ idToken: await google.sign({ sub: 'g-123', email: 'ravi@gmail.com' }) });
    expect(again.status).toBe(200);
    expect(again.body.user.id).toBe(created.body.user.id);
  });

  it('rejects tokens for another app or with an unverified email', async () => {
    const otherApp = await request(app)
      .post('/v1/auth/google')
      .send({
        idToken: await google.sign({ sub: 'g-1', email: 'a@gmail.com', aud: 'someone-else' }),
      });
    expect(otherApp.body.code).toBe('INVALID_TOKEN');

    const unverified = await request(app)
      .post('/v1/auth/google')
      .send({
        idToken: await google.sign({ sub: 'g-1', email: 'a@gmail.com', email_verified: false }),
      });
    expect(unverified.body.code).toBe('INVALID_TOKEN');
  });

  it('protects against pre-registered accounts: the unverified password is removed', async () => {
    // An attacker registers the victim's email with their own password, never verifying it.
    const attacker = await register('victim@gmail.com');

    const victim = await request(app)
      .post('/v1/auth/google')
      .send({ idToken: await google.sign({ sub: 'g-victim', email: 'victim@gmail.com' }) });
    expect(victim.status).toBe(200);
    expect(victim.body.user).toMatchObject({
      hasPassword: false,
      authProviders: ['google'],
      emailVerified: true,
    });

    expect((await request(app).get('/v1/me').set(bearer(attacker.accessToken))).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/v1/auth/login')
          .send({ email: 'victim@gmail.com', password: PASSWORD })
      ).status,
    ).toBe(401);
  });

  it('links Google to a verified password account and keeps the password', async () => {
    const { accessToken } = await register('meera@gmail.com');
    const code = outbox.lastCode('meera@gmail.com', 'verify_email');
    await request(app)
      .post('/v1/auth/email/verify/confirm')
      .set(bearer(accessToken))
      .send({ code })
      .expect(200);

    const res = await request(app)
      .post('/v1/auth/google')
      .send({ idToken: await google.sign({ sub: 'g-meera', email: 'meera@gmail.com' }) });
    expect(res.body.user.authProviders.sort()).toEqual(['google', 'password']);
    expect((await request(app).get('/v1/me').set(bearer(accessToken))).status).toBe(200);
  });
});

describe('consents and legal documents', () => {
  it('serves the legal documents with their versions', async () => {
    const res = await request(app).get('/v1/legal/terms').set('Accept-Language', 'hi');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      doc: 'terms',
      version: CURRENT_CONSENTS.termsVersion,
      status: 'draft',
      locale: 'en',
      requestedLocale: 'hi',
    });
    expect(res.body.content).toContain('Terms of Service');
    expect((await request(app).get('/v1/legal/cookies')).status).toBe(400);
  });

  it('records grants and withdrawals in an append-only ledger', async () => {
    const { accessToken, user } = await register();
    const list = await request(app).get('/v1/privacy/consents').set(bearer(accessToken));
    expect(list.body.consents).toHaveLength(9);
    expect(
      list.body.consents.find((c: { purpose: string }) => c.purpose === 'terms'),
    ).toMatchObject({ granted: true, required: true });

    const version = CURRENT_CONSENTS.privacyNoticeVersion;
    const put = (purpose: string, granted: boolean, noticeVersion = version) =>
      request(app)
        .put(`/v1/privacy/consents/${purpose}`)
        .set(bearer(accessToken))
        .send({ granted, noticeVersion, channel: 'android' });

    expect((await put('marketing_email', true)).body).toMatchObject({
      purpose: 'marketing_email',
      granted: true,
    });
    expect((await put('marketing_email', false)).body.granted).toBe(false);
    expect(await Consent.countDocuments({ userId: user.id, purpose: 'marketing_email' })).toBe(2);

    expect((await put('terms', false, CURRENT_CONSENTS.termsVersion)).body.code).toBe(
      'CONSENT_NOT_WITHDRAWABLE',
    );
    expect((await put('analytics', true, 'old')).body.code).toBe('NOTICE_VERSION_MISMATCH');
  });
});

describe('health profile', () => {
  const answers = {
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

  it('requires consent, encrypts at rest, and deletes on withdrawal', async () => {
    const { accessToken, user } = await register();
    const blocked = await request(app)
      .put('/v1/health-profile')
      .set(bearer(accessToken))
      .send(answers);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('CONSENT_REQUIRED');

    const consent = (granted: boolean) =>
      request(app)
        .put('/v1/privacy/consents/health_data_processing')
        .set(bearer(accessToken))
        .send({ granted, noticeVersion: CURRENT_CONSENTS.privacyNoticeVersion });
    await consent(true).expect(200);

    const saved = await request(app)
      .put('/v1/health-profile')
      .set(bearer(accessToken))
      .send(answers);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      riskLevel: 'moderate',
      answers: { conditions: ['pcos', 'thyroid_hypo'] },
    });

    const raw = await db
      .collection('health_profiles')
      .findOne({ userId: new mongoose.Types.ObjectId(user.id) });
    expect(raw?.answersEnc).toMatch(/^v1\./);
    expect(JSON.stringify(raw)).not.toMatch(/pcos|thyroid|knee/);

    const read = await request(app).get('/v1/health-profile').set(bearer(accessToken));
    expect(read.body.answers).toEqual({ ...answers });

    await consent(false).expect(200);
    expect(await HealthProfile.countDocuments()).toBe(0);
    expect((await request(app).get('/v1/health-profile').set(bearer(accessToken))).status).toBe(
      403,
    );
  });

  it('serves the questionnaire in Hindi', async () => {
    const res = await request(app)
      .get('/v1/health-profile/questionnaire')
      .set('Accept-Language', 'hi');
    expect(res.body.readiness[0].text).toMatch(/डॉक्टर/);
  });
});

describe('onboarding and profile', () => {
  const steps = {
    basics: { displayName: 'Asha', sexForCalc: 'female' },
    body: { heightCm: 162, currentWeightKg: 68 },
    goal: { goal: 'weight_loss', targetWeightKg: 60 },
    activity: { activityLevel: 'light', experience: 'beginner' },
    workout: {
      location: 'home',
      daysPerWeek: 3,
      preferredDays: [1, 3, 5],
      sessionMinutes: 30,
      equipment: ['yoga_mat'],
    },
    diet: {
      type: 'vegetarian',
      allergies: ['peanut'],
      cuisines: ['south_indian'],
      mealsPerDay: 4,
      budget: 'medium',
      region: 'KA',
    },
  };

  it('walks through every step and completes', async () => {
    const { accessToken } = await register();
    const auth = bearer(accessToken);

    const initial = await request(app).get('/v1/onboarding').set(auth).set('Accept-Language', 'hi');
    expect(initial.body).toMatchObject({ completed: false, nextStep: 'basics' });
    expect(initial.body.steps[0].title).toBe('आपके बारे में');

    const early = await request(app).post('/v1/onboarding/complete').set(auth);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('ONBOARDING_INCOMPLETE');

    for (const [step, data] of Object.entries(steps)) {
      const res = await request(app).patch(`/v1/onboarding/steps/${step}`).set(auth).send(data);
      expect(res.status, `${step}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    const done = await request(app).post('/v1/onboarding/complete').set(auth);
    expect(done.body).toMatchObject({ completed: true, nextStep: 'lifestyle' });

    const me = await request(app).get('/v1/me').set(auth);
    expect(me.body).toMatchObject({ displayName: 'Asha', onboarding: { completed: true } });

    const profile = await request(app).get('/v1/profile').set(auth);
    expect(profile.body.diet).toMatchObject({
      type: 'vegetarian',
      jainFriendly: false,
      restrictions: [],
    });
  });

  it('validates steps with field paths, including cross-step rules', async () => {
    const auth = bearer((await register()).accessToken);
    const bad = await request(app)
      .patch('/v1/onboarding/steps/body')
      .set(auth)
      .send({ heightCm: 90, currentWeightKg: 68 });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].path).toBe('body.heightCm');

    expect(
      (await request(app).patch('/v1/onboarding/steps/unknown').set(auth).send({})).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch('/v1/onboarding/steps/basics')
          .set(auth)
          .send({ ...steps.basics, extra: 1 })
      ).status,
    ).toBe(400);

    await request(app).patch('/v1/onboarding/steps/body').set(auth).send(steps.body).expect(200);
    const target = await request(app)
      .patch('/v1/onboarding/steps/goal')
      .set(auth)
      .send({ goal: 'weight_loss', targetWeightKg: 75 });
    expect(target.status).toBe(400);
    expect(target.body.errors[0].path).toBe('body.goal.targetWeightKg');

    const days = await request(app)
      .patch('/v1/onboarding/steps/workout')
      .set(auth)
      .send({ ...steps.workout, preferredDays: [1, 2] });
    expect(days.body.errors[0].path).toBe('body.preferredDays');
  });

  it('updates profile sections and rejects unknown ones', async () => {
    const auth = bearer((await register()).accessToken);
    const ok = await request(app)
      .patch('/v1/profile')
      .set(auth)
      .send({ body: steps.body, lifestyle: { sleepHours: 7 } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ body: steps.body, lifestyle: { sleepHours: 7 } });
    expect(ok.body.onboarding.completedSteps).toEqual(['body', 'lifestyle']);

    expect((await request(app).patch('/v1/profile').set(auth).send({ medical: {} })).status).toBe(
      400,
    );
  });

  it('updates account preferences', async () => {
    const auth = bearer((await register()).accessToken);
    const res = await request(app)
      .patch('/v1/me')
      .set(auth)
      .send({ locale: 'hi', timezone: 'Asia/Kolkata', units: 'metric' });
    expect(res.body).toMatchObject({ locale: 'hi', timezone: 'Asia/Kolkata' });
    expect(
      (await request(app).patch('/v1/me').set(auth).send({ timezone: 'Mars/Base' })).status,
    ).toBe(400);
  });
});

describe('API documentation', () => {
  it('documents the new endpoints and serves Swagger UI', async () => {
    const doc = await request(app).get('/v1/openapi.json');
    expect(Object.keys(doc.body.paths)).toEqual(
      expect.arrayContaining([
        '/v1/auth/register',
        '/v1/me',
        '/v1/onboarding',
        '/v1/health-profile',
        '/v1/targets/current',
        '/v1/targets/preview',
      ]),
    );
    expect(doc.body.components.securitySchemes.bearerAuth).toMatchObject({ scheme: 'bearer' });

    const ui = await request(app).get('/docs/').redirects(1);
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('swagger-ui');
    expect(ui.headers['content-security-policy']).toContain("script-src 'self'");
  });
});
