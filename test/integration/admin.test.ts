import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices, type Adapters, type Services } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import {
  ActivityDay,
  AdminCounter,
  AdminSession,
  AnalyticsDaily,
  AuditLog,
  Campaign,
  ConfigHistory,
  Feedback,
  StaffInvite,
  StaffSecurity,
  SupportTicket,
} from '../../src/modules/admin/admin.models.js';
import { adminRouteTable } from '../../src/modules/admin/admin.routes.js';
import { addDays, istDay } from '../../src/modules/admin/analytics.service.js';
import { base32Decode, totp } from '../../src/modules/admin/totp.js';
import { AiUsage } from '../../src/ai/usage.model.js';
import {
  Payment,
  Subscription,
  EntitlementGrant,
} from '../../src/modules/billing/billing.models.js';
import { currentNoticeVersion } from '../../src/modules/consents/consent.service.js';
import { Notification, PushToken } from '../../src/modules/progress/notification.models.js';
import type { PushMessage, PushSender, PushTicket } from '../../src/modules/progress/push.js';
import { Profile } from '../../src/modules/profile/profile.model.js';
import type { SystemConfigModel } from '../../src/modules/system/system-config.model.js';
import { SystemConfigService } from '../../src/modules/system/system-config.service.js';
import { Session } from '../../src/modules/auth/session.model.js';
import { User } from '../../src/modules/users/user.model.js';
import { hasPermission, ROLES, type Role } from '../../src/modules/users/roles.js';
import {
  ADULT_DOB,
  CapturingOutbox,
  CURRENT_CONSENTS,
  testAdapters,
  testServicesEnv,
} from '../helpers/auth-fixtures.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';
import {
  FAKE_KEY_ID,
  FAKE_KEY_SECRET,
  FAKE_WEBHOOK_SECRET,
  FakeRazorpay,
} from '../support/billing.js';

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
  '20270101000000-billing.js',
  '20270101100000-admin.js',
];
const ADMIN_MODELS = [
  StaffSecurity,
  AdminSession,
  StaffInvite,
  AuditLog,
  ConfigHistory,
  Campaign,
  SupportTicket,
  Feedback,
  ActivityDay,
  AnalyticsDaily,
] as unknown as mongoose.Model<object>[];

class FakePush implements PushSender {
  readonly sent: PushMessage[] = [];
  send(messages: readonly PushMessage[]): Promise<PushTicket[]> {
    this.sent.push(...messages);
    return Promise.resolve(messages.map((_, i) => ({ status: 'ok' as const, id: `t${i}` })));
  }
}

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let outbox: CapturingOutbox;
let push: FakePush;
let razorpay: FakeRazorpay;
let clockOffsetMs = 0;
/** Imported after the migrations run, so Mongoose doesn't create the collection first. */
let SystemConfig: SystemConfigModel;
const queuedCampaigns: string[] = [];
const now = () => new Date(Date.now() + clockOffsetMs);
const advance = (ms: number) => {
  clockOffsetMs += ms;
};
const MIN = 60_000;

function rebuild(overrides: Partial<Adapters> = {}) {
  outbox = new CapturingOutbox();
  push = new FakePush();
  razorpay = new FakeRazorpay();
  razorpay.now = now;
  services = buildServices(
    testServicesEnv({
      RAZORPAY_KEY_ID: FAKE_KEY_ID,
      RAZORPAY_KEY_SECRET: FAKE_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET,
    }),
    silentLogger,
    testAdapters({
      outbox,
      push,
      razorpay,
      clock: now,
      campaignJobs: {
        enqueue: (id) => {
          queuedCampaigns.push(id);
          return Promise.resolve();
        },
      },
      ...overrides,
    }),
  );
  app = buildTestApp({
    services,
    systemConfig: new SystemConfigService(SystemConfig, silentLogger),
    env: { BODY_LIMIT: '100kb' },
  });
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_admin_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  ({ SystemConfig } = await import('../../src/modules/system/system-config.model.js'));
}, 180_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of [...ADMIN_MODELS, AdminCounter as unknown as mongoose.Model<object>]) {
    await model.deleteMany({});
  }
  for (const model of [
    User,
    Session,
    Notification,
    PushToken,
    Profile,
    Subscription,
    Payment,
    EntitlementGrant,
  ]) {
    await (model as unknown as mongoose.Model<object>).deleteMany({});
  }
  await db.collection('system_config').deleteMany({
    key: { $nin: ['app.android.minVersion', 'app.android.latestVersion', 'app.maintenance'] },
  });
  await db.collection('consents').deleteMany({});
  clockOffsetMs = 0;
  queuedCampaigns.length = 0;
  rebuild();
});

// ----- Helpers -----------------------------------------------------------------------------------

const PASSWORD = 'correct horse battery';
let seq = 0;

async function signUp(email = `user${++seq}@example.com`) {
  const res = await request(app)
    .post('/v1/auth/register')
    .send({ email, password: PASSWORD, dob: ADULT_DOB, consents: CURRENT_CONSENTS });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    auth: { Authorization: `Bearer ${res.body.accessToken as string}` },
    userId: res.body.user.id as string,
    email,
  };
}

interface Staff {
  auth: Record<string, string>;
  userId: string;
  email: string;
  secret: Buffer;
  recoveryCodes: string[];
  role: Role;
}

/** A fresh 6-digit code: moves the clock one TOTP step so it is never a replay. */
function codeFor(staff: Pick<Staff, 'secret'>) {
  advance(30_000);
  return totp(staff.secret, now());
}

/** Bootstrap → temp password → new password → enrol → verify: a full staff sign-in. */
async function staffSession(role: Role, email = `staff${++seq}@example.com`): Promise<Staff> {
  const created = await services.admin.staff.createOrPromote(email, role as never, ADULT_DOB);
  let res = await request(app)
    .post('/v1/admin/auth/login')
    .send({ email, password: created.temporaryPassword });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({
    mfaRequired: true,
    passwordChangeRequired: true,
    enrolmentRequired: true,
  });
  res = await request(app)
    .post('/v1/auth/mfa/password')
    .send({ mfaToken: res.body.mfaToken, newPassword: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const mfaToken = res.body.mfaToken as string;
  res = await request(app).post('/v1/auth/mfa/enrol').send({ mfaToken });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const secret = base32Decode(res.body.secret as string);
  res = await request(app)
    .post('/v1/auth/mfa/verify')
    .send({ mfaToken, code: codeFor({ secret }) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.recoveryCodes).toHaveLength(10);
  return {
    auth: { Authorization: `Bearer ${res.body.accessToken as string}` },
    userId: res.body.staff.id as string,
    email,
    secret,
    recoveryCodes: res.body.recoveryCodes as string[],
    role,
  };
}

/** Signs in again (already enrolled). */
async function staffLogin(staff: Staff) {
  const login = await request(app)
    .post('/v1/admin/auth/login')
    .send({ email: staff.email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  expect(login.body.enrolmentRequired).toBe(false);
  return login.body.mfaToken as string;
}

const stepUp = (staff: Staff) =>
  request(app)
    .post('/v1/admin/step-up')
    .set(staff.auth)
    .send({ code: codeFor(staff) })
    .expect(200);

const anyId = () => new Types.ObjectId().toHexString();
const fill = (p: string) => p.replace(/:(\w+)/g, () => anyId());

// ----- Migration --------------------------------------------------------------------------------

describe('migration 20270101100000-admin', () => {
  it('declares the same indexes as the models and refuses to drop the audit log', async () => {
    for (const model of ADMIN_MODELS) {
      const diff = await model.diffIndexes();
      expect(diff, model.collection.collectionName).toEqual({ toDrop: [], toCreate: [] });
    }
    await services.admin.audit.record({
      actorId: null,
      actorRole: 'system',
      action: 'test',
      targetType: 'test',
    });
    await expect((await loadMigration('20270101100000-admin.js')).down(db)).rejects.toThrow(
      /Refusing/,
    );
  });

  it('allows the staff deletion channel and the new notification categories', async () => {
    const userId = new Types.ObjectId();
    await db.collection('account_deletions').insertOne({
      userId,
      requestedAt: new Date(),
      scheduledFor: new Date(),
      via: 'staff',
      startedAt: null,
    });
    await db.collection('notifications').insertOne({
      userId,
      category: 'offers',
      code: 'campaign',
      push: 'none',
      createdAt: new Date(),
    });
    await expect(
      db
        .collection('analytics_daily')
        .insertOne({ day: '2026-12-01', metrics: { dau: 1 }, computedAt: new Date(), userId }),
    ).rejects.toThrow();
    await db.collection('account_deletions').deleteMany({});
  });
});

// ----- Staff sign-in -------------------------------------------------------------------------------

describe('staff sign-in with TOTP', () => {
  it('runs the whole first sign-in and returns permissions', async () => {
    const admin = await staffSession('admin');
    const me = await request(app).get('/v1/admin/me').set(admin.auth).expect(200);
    expect(me.body).toMatchObject({
      role: 'admin',
      idleTimeoutSec: 1800,
      recoveryCodesRemaining: 10,
    });
    expect(me.body.permissions).toContain('users:pii:read');
    expect(me.body.permissions).not.toContain('roles:write');
    const sec = await StaffSecurity.findOne({ userId: admin.userId }).lean();
    expect(sec?.totpSecret).not.toContain(me.body.id); // stored encrypted
    expect(sec?.recoveryCodes.every((c) => /^[a-f0-9]{64}$/.test(c.hash))).toBe(true);
    const actions = (await AuditLog.find().sort({ seq: 1 }).lean()).map((e) => e.action);
    expect(actions).toEqual(['staff.mfa_enrolled']);
  });

  it('answers non-staff and wrong passwords the same way', async () => {
    const user = await signUp();
    const a = await request(app)
      .post('/v1/admin/auth/login')
      .send({ email: user.email, password: PASSWORD });
    const b = await request(app)
      .post('/v1/admin/auth/login')
      .send({ email: 'nobody@example.com', password: PASSWORD });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.code).toBe('INVALID_CREDENTIALS');
    expect(b.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('refuses replayed codes, accepts each recovery code once', async () => {
    const admin = await staffSession('admin');
    const mfaToken = await staffLogin(admin);
    const code = codeFor(admin);
    await request(app).post('/v1/auth/mfa/verify').send({ mfaToken, code }).expect(200);
    const replay = await request(app).post('/v1/auth/mfa/verify').send({ mfaToken, code });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('INVALID_CODE');
    const recovery = admin.recoveryCodes[0]!;
    await request(app)
      .post('/v1/auth/mfa/verify')
      .send({ mfaToken, recoveryCode: recovery })
      .expect(200);
    await request(app)
      .post('/v1/auth/mfa/verify')
      .send({ mfaToken, recoveryCode: recovery })
      .expect(401);
  });

  it('rejects admin routes for sessions without TOTP, and normal sign-in for staff stays usable', async () => {
    const admin = await staffSession('admin');
    // The same account through the ordinary app login has no admin session.
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: admin.email, password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const res = await request(app)
      .get('/v1/admin/me')
      .set({ Authorization: `Bearer ${login.body.accessToken as string}` });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('MFA_REQUIRED');
    await request(app).get('/v1/admin/me').expect(401);
  });

  it('expires after 30 idle minutes and after 8 hours regardless', async () => {
    const admin = await staffSession('admin');
    advance(29 * MIN);
    await request(app).get('/v1/admin/me').set(admin.auth).expect(200);
    advance(31 * MIN);
    const idle = await request(app).get('/v1/admin/me').set(admin.auth);
    expect(idle.status).toBe(401);
    expect(idle.body.code).toBe('ADMIN_SESSION_EXPIRED');
    // A fresh session kept busy still ends at 8 hours.
    const mfaToken = await staffLogin(admin);
    const v = await request(app)
      .post('/v1/auth/mfa/verify')
      .send({ mfaToken, code: codeFor(admin) })
      .expect(200);
    const auth = { Authorization: `Bearer ${v.body.accessToken as string}` };
    const session = await AdminSession.findOne({ userId: admin.userId }).lean();
    await AdminSession.updateOne(
      { _id: session!._id },
      { $set: { absoluteExpiresAt: new Date(now().getTime() + 1_000) } },
    );
    advance(2_000);
    const abs = await request(app).get('/v1/admin/me').set(auth);
    expect(abs.body.code).toBe('ADMIN_SESSION_EXPIRED');
  });

  it('needs step-up within 5 minutes for sensitive actions', async () => {
    const admin = await staffSession('admin');
    const user = await signUp();
    // Signing in with a code counts as a step-up for 5 minutes.
    await request(app)
      .post(`/v1/admin/users/${user.userId}/reveal`)
      .set(admin.auth)
      .send({ reason: 'support call' })
      .expect(200);
    advance(6 * MIN);
    const stale = await request(app)
      .post(`/v1/admin/users/${user.userId}/reveal`)
      .set(admin.auth)
      .send({ reason: 'support call' });
    expect(stale.status).toBe(403);
    expect(stale.body.code).toBe('STEP_UP_REQUIRED');
    await stepUp(admin);
    const ok = await request(app)
      .post(`/v1/admin/users/${user.userId}/reveal`)
      .set(admin.auth)
      .send({ reason: 'support call' })
      .expect(200);
    expect(ok.body.email).toBe(user.email);
    expect(ok.body.dob).toBe(ADULT_DOB);
  });

  it('invites staff by email; the link sets a password once', async () => {
    const boss = await staffSession('super_admin');
    const res = await request(app)
      .post('/v1/admin/staff/invites')
      .set(boss.auth)
      .send({ email: 'new.analyst@example.com', role: 'analyst', reason: 'new hire' })
      .expect(201);
    expect(res.body.accountExists).toBe(false);
    const mail = outbox.sent.find((m) => m.template === 'staff_invite');
    expect(mail?.to).toBe('new.analyst@example.com');
    const url = new URL((mail!.data as { url: string }).url);
    expect(url.origin).toBe('https://admin.nutrix.test');
    const token = url.searchParams.get('token')!;
    await request(app)
      .post('/v1/admin/auth/invite/accept')
      .send({ token, password: PASSWORD })
      .expect(400); // dob needed
    await request(app)
      .post('/v1/admin/auth/invite/accept')
      .send({ token, password: PASSWORD, dob: ADULT_DOB })
      .expect(200);
    await request(app)
      .post('/v1/admin/auth/invite/accept')
      .send({ token, password: PASSWORD, dob: ADULT_DOB })
      .expect(400);
    const login = await request(app)
      .post('/v1/admin/auth/login')
      .send({ email: 'new.analyst@example.com', password: PASSWORD })
      .expect(200);
    expect(login.body).toMatchObject({ enrolmentRequired: true, passwordChangeRequired: false });
    const staff = await request(app).get('/v1/admin/staff').set(boss.auth).expect(200);
    expect(staff.body.items.map((s: { role: string }) => s.role).sort()).toEqual([
      'analyst',
      'super_admin',
    ]);
  });
});

// ----- Authorization matrix -----------------------------------------------------------------------

describe('authorization on every admin route', () => {
  const table = adminRouteTable().filter((r) => r.path !== '/admin/logout');

  it('has a permission or own-session scope on every route', () => {
    expect(table.length).toBeGreaterThan(40);
    for (const r of adminRouteTable()) {
      if (r.permission === null)
        expect(['/admin/me', '/admin/step-up', '/admin/recovery-codes', '/admin/logout']).toContain(
          r.path,
        );
    }
  });

  it.each(ROLES.filter((r) => r !== 'user'))(
    '%s: allowed exactly where the role has the permission',
    async (role) => {
      const staff = await staffSession(role);
      for (const r of table) {
        const res = await request(app)
          [r.method](`/v1${fill(r.path)}`)
          .set(staff.auth)
          .send({});
        const allowed = r.permission === null || hasPermission(role, r.permission);
        const label = `${role} ${r.method.toUpperCase()} ${r.path} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`;
        if (allowed) expect([401, 403], label).not.toContain(res.status);
        else {
          expect(res.status, label).toBe(403);
          expect(res.body.code, label).toBe('FORBIDDEN');
        }
      }
    },
  );

  it('user: every admin route needs an admin session', async () => {
    const user = await signUp();
    for (const r of adminRouteTable()) {
      const res = await request(app)
        [r.method](`/v1${fill(r.path)}`)
        .set(user.auth)
        .send({});
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
      expect(res.body.code).toBe('MFA_REQUIRED');
      const anon = await request(app)
        [r.method](`/v1${fill(r.path)}`)
        .send({});
      expect(anon.status).toBe(401);
    }
  });

  it('applies role changes immediately (the database role wins over the token)', async () => {
    const boss = await staffSession('super_admin');
    const admin = await staffSession('admin');
    await request(app).get('/v1/admin/users').set(admin.auth).expect(200);
    await request(app)
      .put(`/v1/admin/users/${admin.userId}/role`)
      .set(boss.auth)
      .send({ role: 'support', reason: 'team move' })
      .expect(200);
    // Role changes end the person's sessions.
    expect((await request(app).get('/v1/admin/users').set(admin.auth)).status).toBe(401);
  });
});

// ----- Users ------------------------------------------------------------------------------------

describe('users', () => {
  it('finds by exact email or id only, masks PII, never shows health data', async () => {
    const support = await staffSession('support');
    const user = await signUp('priya.sharma@example.com');
    const byEmail = await request(app)
      .get('/v1/admin/users')
      .query({ q: 'priya.sharma@example.com' })
      .set(support.auth)
      .expect(200);
    expect(byEmail.body.items).toHaveLength(1);
    expect(byEmail.body.items[0].email).toBe('pr•••@e•••.com');
    const partial = await request(app)
      .get('/v1/admin/users')
      .query({ q: 'priya' })
      .set(support.auth)
      .expect(200);
    expect(partial.body.items).toHaveLength(0);
    const detail = await request(app)
      .get(`/v1/admin/users/${user.userId}`)
      .set(support.auth)
      .expect(200);
    expect(JSON.stringify(detail.body)).not.toContain('priya.sharma');
    expect(detail.body).not.toHaveProperty('health');
    expect(detail.body.sessions).toHaveLength(1);
    expect(detail.body.consents.length).toBeGreaterThan(0);
    expect(detail.body.activity).toMatchObject({ foodLogEntries: 0, workoutSessions: 0 });
    // Support can read but not reveal.
    await request(app)
      .post(`/v1/admin/users/${user.userId}/reveal`)
      .set(support.auth)
      .send({ reason: 'x x x' })
      .expect(403);
  });

  it('filters by role, status, tier and creation date, with cursor pages', async () => {
    const admin = await staffSession('admin');
    const users = [];
    for (let i = 0; i < 5; i++) users.push(await signUp());
    await services.billing.grant(users[0]!.userId, { days: 30, reason: 'test', grantedBy: 'test' });
    const premium = await request(app)
      .get('/v1/admin/users')
      .query({ tier: 'premium' })
      .set(admin.auth)
      .expect(200);
    expect(premium.body.items.map((u: { id: string }) => u.id)).toEqual([users[0]!.userId]);
    const first = await request(app)
      .get('/v1/admin/users')
      .query({ role: 'user', limit: 2 })
      .set(admin.auth)
      .expect(200);
    expect(first.body.items).toHaveLength(2);
    const second = await request(app)
      .get('/v1/admin/users')
      .query({ role: 'user', limit: 2, cursor: first.body.nextCursor })
      .set(admin.auth)
      .expect(200);
    expect(second.body.items).toHaveLength(2);
    expect(second.body.items[0].id).not.toBe(first.body.items[1].id);
    const future = await request(app)
      .get('/v1/admin/users')
      .query({ createdFrom: new Date(Date.now() + 86_400_000).toISOString() })
      .set(admin.auth)
      .expect(200);
    expect(future.body.items).toHaveLength(0);
  });

  it('suspends: sessions revoked, sign-in refused; unsuspend restores', async () => {
    const admin = await staffSession('admin');
    const user = await signUp();
    await request(app)
      .post(`/v1/admin/users/${user.userId}/suspend`)
      .set(admin.auth)
      .send({})
      .expect(400); // reason required
    await request(app)
      .post(`/v1/admin/users/${user.userId}/suspend`)
      .set(admin.auth)
      .send({ reason: 'chargeback fraud' })
      .expect(200);
    expect((await request(app).get('/v1/me').set(user.auth)).status).toBe(401);
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(403);
    expect(login.body.code).toBe('ACCOUNT_SUSPENDED');
    // A wrong password still gets the generic answer: suspension isn't revealed without it.
    const wrong = await request(app)
      .post('/v1/auth/login')
      .send({ email: user.email, password: 'not-the-password-123' });
    expect(wrong.status).toBe(401);
    await request(app)
      .post(`/v1/admin/users/${user.userId}/unsuspend`)
      .set(admin.auth)
      .send({ reason: 'resolved' })
      .expect(200);
    await request(app)
      .post('/v1/auth/login')
      .send({ email: user.email, password: PASSWORD })
      .expect(200);
    const entry = await AuditLog.findOne({ action: 'user.suspended' }).lean();
    expect(entry).toMatchObject({
      targetId: user.userId,
      reason: 'chargeback fraud',
      actorRole: 'admin',
    });
    expect(entry?.changes).toEqual({
      before: { status: 'active' },
      after: { status: 'suspended' },
    });
  });

  it('forces logout, grants and revokes Premium (no cross-user grant ids)', async () => {
    const admin = await staffSession('admin');
    const user = await signUp();
    const other = await signUp();
    const out = await request(app)
      .post(`/v1/admin/users/${user.userId}/logout`)
      .set(admin.auth)
      .send({ reason: 'lost phone' })
      .expect(200);
    expect(out.body.revokedSessions).toBe(1);
    expect((await request(app).get('/v1/me').set(user.auth)).status).toBe(401);
    const endsAt = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const grant = await request(app)
      .post(`/v1/admin/users/${user.userId}/premium`)
      .set(admin.auth)
      .send({ endsAt, reason: 'service outage' })
      .expect(201);
    expect((await services.entitlements.entitlementFor(user.userId)).tier).toBe('premium');
    await request(app)
      .delete(`/v1/admin/users/${other.userId}/premium/${grant.body.id as string}`)
      .set(admin.auth)
      .send({ reason: 'oops' })
      .expect(404);
    await request(app)
      .delete(`/v1/admin/users/${user.userId}/premium/${grant.body.id as string}`)
      .set(admin.auth)
      .send({ reason: 'ended' })
      .expect(204);
    expect((await services.entitlements.entitlementFor(user.userId)).tier).toBe('free');
  });

  it('role changes: super admin only, never the last super admin', async () => {
    const boss = await staffSession('super_admin');
    const admin = await staffSession('admin');
    const user = await signUp();
    await request(app)
      .put(`/v1/admin/users/${user.userId}/role`)
      .set(admin.auth)
      .send({ role: 'support', reason: 'x x x' })
      .expect(403);
    await request(app)
      .put(`/v1/admin/users/${boss.userId}/role`)
      .set(boss.auth)
      .send({ role: 'admin', reason: 'stepping down' })
      .expect(409);
    const r = await request(app)
      .put(`/v1/admin/users/${user.userId}/role`)
      .set(boss.auth)
      .send({ role: 'support', reason: 'hired' })
      .expect(200);
    expect(r.body).toEqual({ before: 'user', after: 'support' });
    await request(app)
      .delete(`/v1/admin/staff/${user.userId}`)
      .set(boss.auth)
      .send({ reason: 'left' })
      .expect(204);
    expect((await User.findById(user.userId).lean())?.role).toBe('user');
  });

  it("schedules deletion on the user's behalf via the privacy flow", async () => {
    const admin = await staffSession('admin');
    const user = await signUp();
    const res = await request(app)
      .post(`/v1/admin/users/${user.userId}/deletion`)
      .set(admin.auth)
      .send({ reason: 'emailed support' })
      .expect(200);
    expect(res.body.status).toBe('scheduled');
    expect((await User.findById(user.userId).lean())?.status).toBe('pending_deletion');
    expect(
      outbox.sent.some((m) => m.template === 'deletion_scheduled' && m.to === user.email),
    ).toBe(true);
    expect((await db.collection('account_deletions').findOne({}))?.via).toBe('staff');
  });
});

// ----- Billing ------------------------------------------------------------------------------------

describe('subscriptions and refunds', () => {
  async function subscribe(user: Awaited<ReturnType<typeof signUp>>) {
    await services.billing.ensureRazorpayPlans();
    const created = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', `admin-${++seq}`)
      .send({ planId: 'premium_monthly' })
      .expect(201);
    const subscriptionId = created.body.subscriptionId as string;
    const payment = razorpay.pay(subscriptionId);
    await request(app)
      .post('/v1/billing/razorpay/verify')
      .set(user.auth)
      .send({
        razorpay_payment_id: payment.id,
        razorpay_subscription_id: subscriptionId,
        razorpay_signature: FakeRazorpay.checkoutSignature(payment.id, subscriptionId),
      })
      .expect(200);
  }

  it('lists across providers, refunds partially with step-up and audit', async () => {
    const admin = await staffSession('admin');
    const support = await staffSession('support');
    const user = await signUp();
    await subscribe(user);
    const subs = await request(app)
      .get('/v1/admin/subscriptions')
      .query({ provider: 'razorpay' })
      .set(support.auth)
      .expect(200);
    expect(subs.body.items).toHaveLength(1);
    const detail = await request(app)
      .get(`/v1/admin/subscriptions/${subs.body.items[0].id as string}`)
      .set(support.auth)
      .expect(200);
    expect(detail.body.payments).toHaveLength(1);
    const paymentId = detail.body.payments[0].id as string;
    await request(app)
      .post(`/v1/admin/payments/${paymentId}/refund`)
      .set(support.auth)
      .send({ reason: 'x x x' })
      .expect(403);
    advance(6 * MIN);
    const stale = await request(app)
      .post(`/v1/admin/payments/${paymentId}/refund`)
      .set(admin.auth)
      .send({ amountPaise: 1_000, reason: 'double charge' });
    expect(stale.body.code).toBe('STEP_UP_REQUIRED');
    await stepUp(admin);
    const refunded = await request(app)
      .post(`/v1/admin/payments/${paymentId}/refund`)
      .set(admin.auth)
      .send({ amountPaise: 1_000, reason: 'double charge' })
      .expect(200);
    expect(refunded.body).toMatchObject({ refundedPaise: 1_000, refundablePaise: 1_900 });
    const entry = await AuditLog.findOne({ action: 'payment.refunded' }).lean();
    expect(entry).toMatchObject({ targetId: paymentId, reason: 'double charge' });
    const recon = await request(app)
      .post(`/v1/admin/subscriptions/${subs.body.items[0].id as string}/reconcile`)
      .set(admin.auth)
      .send({})
      .expect(200);
    expect(recon.body.status).toBe('active');
  });
});

// ----- Config -----------------------------------------------------------------------------------

describe('system config and feature flags', () => {
  it('validates, versions, rolls back, and feature flags reach /v1/config/app', async () => {
    const admin = await staffSession('admin');
    const list = await request(app).get('/v1/admin/config').set(admin.auth).expect(200);
    const keys = list.body.items.map((i: { key: string }) => i.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'features.flags',
        'ads.settings',
        'billing.display',
        'ai.killSwitch',
        'ai.quotas',
        'ai.prices',
        'ai.routing',
        'ai.dailyBudgetUsd',
      ]),
    );
    const bad = await request(app)
      .put('/v1/admin/config/features.flags')
      .set(admin.auth)
      .send({ value: { 'Bad Name': 'yes' }, reason: 'try' });
    expect(bad.status).toBe(400);
    await request(app)
      .put('/v1/admin/config/features.flags')
      .set(admin.auth)
      .send({ value: { new_paywall: true }, reason: 'launch', expectedVersion: 0 })
      .expect(200);
    const conflict = await request(app)
      .put('/v1/admin/config/features.flags')
      .set(admin.auth)
      .send({ value: { new_paywall: false }, reason: 'late', expectedVersion: 0 });
    expect(conflict.status).toBe(409);
    await request(app)
      .put('/v1/admin/config/features.flags')
      .set(admin.auth)
      .send({ value: { new_paywall: false, coach_v2: true }, reason: 'tweak' })
      .expect(200);
    const appConfig = await request(app).get('/v1/config/app').expect(200);
    expect(appConfig.body.features).toEqual({ new_paywall: false, coach_v2: true });
    const history = await request(app)
      .get('/v1/admin/config/features.flags/history')
      .set(admin.auth)
      .expect(200);
    expect(history.body.items.map((h: { version: number }) => h.version)).toEqual([2, 1]);
    const rolled = await request(app)
      .post('/v1/admin/config/features.flags/rollback')
      .set(admin.auth)
      .send({ version: 1, reason: 'revert' })
      .expect(200);
    expect(rolled.body).toMatchObject({ version: 3, value: { new_paywall: true } });
    expect(await AuditLog.countDocuments({ targetType: 'config' })).toBe(3);
  });

  it('ads settings switch placements off; AI kill switch reports AI off', async () => {
    const admin = await staffSession('admin');
    const ads = await request(app).get('/v1/admin/config/ads.settings').set(admin.auth).expect(200);
    const value = {
      ...ads.body.value,
      placements: { ...ads.body.value.placements, today_banner: false },
      maxPerScreen: 2,
    };
    await request(app)
      .put('/v1/admin/config/ads.settings')
      .set(admin.auth)
      .send({ value, reason: 'less ads' })
      .expect(200);
    const cfg = await services.ads.configFor(undefined);
    expect(cfg.placements.today_banner.enabled).toBe(false);
    expect(cfg.frequency.maxPerScreen).toBe(2);
    await request(app)
      .put('/v1/admin/config/ai.killSwitch')
      .set(admin.auth)
      .send({ value: true, reason: 'cost spike' })
      .expect(200);
    const usage = await request(app)
      .get('/v1/admin/ai/usage')
      .query({
        from: new Date(Date.now() - 86_400_000).toISOString(),
        to: new Date().toISOString(),
      })
      .set(admin.auth)
      .expect(200);
    expect(usage.body.status).toMatchObject({
      configured: false,
      killSwitch: true,
      unavailableReason: 'not_configured',
    });
  });
});

// ----- Campaigns --------------------------------------------------------------------------------

describe('notification campaigns', () => {
  async function optIntoOffers(
    user: Awaited<ReturnType<typeof signUp>>,
    token: string,
    consent: boolean,
  ) {
    await request(app)
      .patch('/v1/notifications/preferences')
      .set(user.auth)
      .send({
        categories: { offers: { enabled: true, push: true } },
        quietHours: { start: '00:00', end: '00:00' },
      })
      .expect(200);
    await request(app)
      .post('/v1/notifications/push-tokens')
      .set(user.auth)
      .send({ token, platform: 'android' })
      .expect(201);
    if (consent) {
      await services.consents.record(
        user.userId,
        'marketing_push',
        true,
        currentNoticeVersion('marketing_push'),
        { locale: 'en', channel: 'android' },
      );
    }
  }

  it('targets the segment; promotional pushes only reach opted-in, consenting users', async () => {
    const admin = await staffSession('admin');
    const a = await signUp();
    const b = await signUp();
    const c = await signUp();
    await optIntoOffers(a, 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]', true);
    await optIntoOffers(b, 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]', false); // no consent
    await User.updateOne({ _id: c.userId }, { $set: { locale: 'hi' } });
    const body = {
      name: 'Diwali offer',
      title: { en: 'Festive offer', hi: 'त्योहार ऑफ़र' },
      body: { en: 'Premium for less', hi: 'कम में प्रीमियम' },
      link: '/premium',
      promotional: true,
      push: true,
      segment: { tiers: ['free'], locales: [], inactiveDays: null, onboardingIncomplete: true },
    };
    const dry = await request(app)
      .post('/v1/admin/campaigns/dry-run')
      .set(admin.auth)
      .send(body)
      .expect(200);
    expect(dry.body).toEqual({ targeted: 3, pushEligible: 1 });
    const hiOnly = await request(app)
      .post('/v1/admin/campaigns/dry-run')
      .set(admin.auth)
      .send({ ...body, segment: { ...body.segment, locales: ['hi'] } })
      .expect(200);
    expect(hiOnly.body.targeted).toBe(1);
    const created = await request(app)
      .post('/v1/admin/campaigns')
      .set(admin.auth)
      .send(body)
      .expect(201);
    const id = created.body.id as string;
    await request(app)
      .post(`/v1/admin/campaigns/${id}/schedule`)
      .set(admin.auth)
      .send({})
      .expect(200);
    expect(queuedCampaigns).toEqual([id]);
    await services.admin.campaigns.send(id);
    const done = await request(app).get(`/v1/admin/campaigns/${id}`).set(admin.auth).expect(200);
    expect(done.body).toMatchObject({ status: 'sent', counts: { targeted: 3, inbox: 3, push: 1 } });
    expect(push.sent.map((m) => m.to)).toEqual(['ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]']);
    const cInbox = await Notification.findOne({ userId: c.userId }).lean();
    expect(cInbox).toMatchObject({ category: 'announcements', code: 'campaign', push: 'none' });
    const inbox = await request(app)
      .get('/v1/notifications')
      .set({ ...c.auth, 'Accept-Language': 'hi' })
      .expect(200);
    expect(JSON.stringify(inbox.body)).toContain('त्योहार ऑफ़र');
    // Sending again changes nothing (one per user per campaign).
    await Campaign.updateOne({ _id: id }, { $set: { status: 'sending', cursor: null } });
    await services.admin.campaigns.send(id);
    expect(await Notification.countDocuments({ code: 'campaign' })).toBe(3);
  });

  it('cancels, and premium/inactive segments narrow the audience', async () => {
    const admin = await staffSession('admin');
    const a = await signUp();
    const b = await signUp();
    await services.billing.grant(a.userId, { days: 30, reason: 't', grantedBy: 't' });
    await User.updateOne(
      { _id: b.userId },
      { $set: { lastActiveAt: new Date(Date.now() - 40 * 86_400_000) } },
    );
    const seg = (segment: object) =>
      request(app)
        .post('/v1/admin/campaigns/dry-run')
        .set(admin.auth)
        .send({ promotional: false, push: false, segment })
        .expect(200);
    expect((await seg({ tiers: ['premium'] })).body.targeted).toBe(1);
    expect((await seg({ inactiveDays: 30 })).body.targeted).toBe(1);
    const created = await request(app)
      .post('/v1/admin/campaigns')
      .set(admin.auth)
      .send({ name: 'News', title: { en: 'Hi' }, body: { en: 'News' }, segment: {} })
      .expect(201);
    await request(app)
      .post(`/v1/admin/campaigns/${created.body.id as string}/schedule`)
      .set(admin.auth)
      .send({ scheduledFor: new Date(Date.now() + 86_400_000).toISOString() })
      .expect(200);
    await request(app)
      .post(`/v1/admin/campaigns/${created.body.id as string}/cancel`)
      .set(admin.auth)
      .expect(200);
    expect(await services.admin.campaigns.runBatch(created.body.id as string)).toBe(false);
    expect(await Notification.countDocuments({ code: 'campaign' })).toBe(0);
  });
});

// ----- Support ----------------------------------------------------------------------------------

describe('support tickets and feedback', () => {
  it('runs a ticket end to end and keeps internal notes from the user', async () => {
    const support = await staffSession('support');
    const user = await signUp();
    const other = await signUp();
    const t = await request(app)
      .post('/v1/support/tickets')
      .set(user.auth)
      .send({ subject: 'Cannot log water', message: 'It fails', category: 'bug' })
      .expect(201);
    const id = t.body.id as string;
    expect(t.body.number).toBe(1001);
    await request(app).get(`/v1/support/tickets/${id}`).set(other.auth).expect(404);
    await request(app)
      .post(`/v1/support/tickets/${id}/messages`)
      .set(other.auth)
      .send({ message: 'hi' })
      .expect(404);
    const queue = await request(app)
      .get('/v1/admin/support/tickets')
      .query({ status: 'open' })
      .set(support.auth)
      .expect(200);
    expect(queue.body.items).toHaveLength(1);
    await request(app)
      .post(`/v1/admin/support/tickets/${id}/assign`)
      .set(support.auth)
      .send({ assigneeId: support.userId })
      .expect(200);
    await request(app)
      .post(`/v1/admin/support/tickets/${id}/messages`)
      .set(support.auth)
      .send({ body: 'User on old app', internal: true })
      .expect(201);
    expect(outbox.sent.some((m) => m.template === 'support_reply')).toBe(false);
    const reply = await request(app)
      .post(`/v1/admin/support/tickets/${id}/messages`)
      .set(support.auth)
      .send({ body: 'Please update the app.' })
      .expect(201);
    expect(reply.body.status).toBe('pending_user');
    expect(outbox.sent.find((m) => m.template === 'support_reply')?.to).toBe(user.email);
    expect(await Notification.countDocuments({ userId: user.userId, code: 'support_reply' })).toBe(
      1,
    );
    const mine = await request(app).get('/v1/support/tickets').set(user.auth).expect(200);
    expect(mine.body.items[0].messages.map((m: { body: string }) => m.body)).toEqual([
      'It fails',
      'Please update the app.',
    ]);
    await request(app)
      .post(`/v1/support/tickets/${id}/messages`)
      .set(user.auth)
      .send({ message: 'Works now' })
      .expect(201);
    await request(app)
      .post(`/v1/admin/support/tickets/${id}/status`)
      .set(support.auth)
      .send({ status: 'closed' })
      .expect(200);
    await request(app)
      .post(`/v1/support/tickets/${id}/messages`)
      .set(user.auth)
      .send({ message: 'again' })
      .expect(409);
  });

  it('collects feedback and shows the average', async () => {
    const support = await staffSession('support');
    const user = await signUp();
    await request(app).post('/v1/feedback').set(user.auth).send({ rating: 6 }).expect(400);
    await request(app)
      .post('/v1/feedback')
      .set(user.auth)
      .send({ rating: 5, message: 'Love it', screen: 'today', appVersion: '1.2.0' })
      .expect(201);
    await request(app).post('/v1/feedback').set(user.auth).send({ rating: 2 }).expect(201);
    const list = await request(app).get('/v1/admin/feedback').set(support.auth).expect(200);
    expect(list.body.last30Days).toEqual({ count: 2, averageRating: 3.5 });
  });
});

// ----- Analytics --------------------------------------------------------------------------------

describe('analytics', () => {
  it('rolls up aggregates exactly on fixtures', async () => {
    const analyst = await staffSession('analyst');
    const day = addDays(istDay(new Date()), -1);
    const at = new Date(`${day}T06:00:00Z`); // 11:30 IST
    const ids = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
    // Users registered that day: two, one onboarded through "goal".
    await User.collection.insertMany(
      ids.slice(0, 2).map((_id, i) => ({
        _id,
        email: `a${i}@x.in`,
        role: 'user',
        status: 'active',
        dob: new Date('1990-01-01'),
        createdAt: at,
        updatedAt: at,
      })),
    );
    await Profile.collection.insertOne({
      userId: ids[0],
      onboarding: { version: 1, completedSteps: ['basics', 'body', 'goal'], completedAt: null },
    });
    // Activity: 2 today, 3 in the week.
    await ActivityDay.insertMany([
      { userId: ids[0], day, at },
      { userId: ids[1], day, at },
      { userId: ids[2], day: addDays(day, -3), at },
      { userId: ids[2], day: addDays(day, -40), at },
    ]);
    // Subscriptions: monthly + yearly active at the end of the day, one first-ever purchase.
    const sub = (userId: Types.ObjectId, planId: string, extra: object) => ({
      userId,
      provider: 'razorpay',
      externalId: `sub_${new Types.ObjectId().toHexString()}`,
      purchaseToken: null,
      planId,
      status: 'active',
      providerStatus: 'active',
      currentPeriodStart: at,
      currentPeriodEnd: new Date(at.getTime() + 30 * 86_400_000),
      cancelAtPeriodEnd: false,
      autoRenewing: true,
      graceUntil: null,
      startedAt: at,
      endedAt: null,
      linkedExternalId: null,
      replacedBy: null,
      acknowledged: true,
      testPurchase: false,
      lastSyncedAt: at,
      createdAt: at,
      updatedAt: at,
      ...extra,
    });
    await Subscription.collection.insertMany([
      sub(ids[0]!, 'premium_monthly', {}),
      sub(ids[1]!, 'premium_yearly', { startedAt: new Date(at.getTime() - 90 * 86_400_000) }),
      sub(ids[2]!, 'premium_monthly', {
        status: 'cancelled',
        startedAt: new Date(at.getTime() - 60 * 86_400_000),
        endedAt: at,
      }),
    ]);
    const usage = (
      userId: Types.ObjectId,
      feature: string,
      outcome: string,
      costMicroUsd: number,
    ) => ({
      userId,
      feature,
      outcome,
      costMicroUsd,
      requestedModel: 'claude-haiku-5-5',
      model: 'claude-haiku-5-5',
      promptVersion: 'v1',
      inputTokens: 10,
      outputTokens: 10,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      latencyMs: 100,
      createdAt: at,
    });
    await AiUsage.insertMany([
      usage(ids[0]!, 'coach_chat', 'ok', 1_500),
      usage(ids[0]!, 'coach_chat', 'refused', 500),
      usage(ids[1]!, 'meal_plan', 'ok', 3_000),
    ]);
    // Only counted, so minimal documents (validation bypassed) are enough.
    await db.collection('food_log_entries').insertMany(
      [ids[0], ids[0], ids[1]].map((userId, i) => ({ userId, clientId: `c${i}`, createdAt: at })),
      { bypassDocumentValidation: true },
    );

    const m = await services.admin.analytics.rollUp(day);
    expect(m).toMatchObject({
      dau: 2,
      wau: 3,
      mau: 3,
      registrations: 2,
      funnel_basics: 1,
      funnel_goal: 1,
      funnel_activity: 0,
      conversions: 1,
      premiumSubscriptions: 2,
      mrrPaise: 2_900 + Math.round(24_900 / 12),
      churnedSubscriptions: 1,
      churnRatePct: 50,
      aiMessages: 1,
      aiCalls: 3,
      aiSpendMicroUsd: 5_000,
      logs: 3,
      logsPerActiveUser: 1.5,
    });
    const res = await request(app)
      .get('/v1/admin/analytics')
      .query({ from: addDays(day, -1), to: day, metrics: 'dau,mrrPaise' })
      .set(analyst.auth)
      .expect(200);
    expect(res.body.series).toEqual([
      { day, computedAt: expect.any(String), values: { dau: 2, mrrPaise: m.mrrPaise } },
    ]);
    expect(res.body.missingDays).toEqual([addDays(day, -1)]);
    await request(app)
      .get('/v1/admin/analytics')
      .query({ from: day, to: day, metrics: 'dau,userEmails' })
      .set(analyst.auth)
      .expect(400);
    // Signing in records today's activity.
    const user = await signUp();
    await new Promise((r) => setTimeout(r, 50));
    expect(await ActivityDay.countDocuments({ userId: user.userId, day: istDay(now()) })).toBe(1);
    expect((await User.findById(user.userId).lean())?.lastActiveAt).toBeInstanceOf(Date);
  });
});

// ----- Audit ------------------------------------------------------------------------------------

describe('audit log', () => {
  it('chains every write, filters, and detects tampering', async () => {
    const boss = await staffSession('super_admin');
    const user = await signUp();
    await request(app)
      .post(`/v1/admin/users/${user.userId}/suspend`)
      .set(boss.auth)
      .send({ reason: 'spam' })
      .expect(200);
    await request(app)
      .post(`/v1/admin/users/${user.userId}/unsuspend`)
      .set(boss.auth)
      .send({ reason: 'appeal' })
      .expect(200);
    const list = await request(app)
      .get('/v1/admin/audit')
      .query({ targetId: user.userId })
      .set(boss.auth)
      .expect(200);
    expect(list.body.items.map((e: { action: string }) => e.action)).toEqual([
      'user.unsuspended',
      'user.suspended',
    ]);
    expect(list.body.items[0].requestId).toEqual(expect.any(String));
    const ok = await request(app).get('/v1/admin/audit/verify').set(boss.auth).expect(200);
    expect(ok.body).toMatchObject({ ok: true, brokenAtSeq: null });
    expect(ok.body.entries).toBeGreaterThanOrEqual(3);
    const target = await AuditLog.findOne({ action: 'user.suspended' }).lean();
    await AuditLog.collection.updateOne(
      { _id: target!._id },
      { $set: { reason: 'nothing to see' } },
    );
    const broken = await request(app).get('/v1/admin/audit/verify').set(boss.auth).expect(200);
    expect(broken.body).toMatchObject({ ok: false, brokenAtSeq: target!.seq });
  });

  it('never stores personal data in the diff', async () => {
    const admin = await staffSession('admin');
    const user = await signUp('meera.k@example.com');
    await request(app)
      .post(`/v1/admin/users/${user.userId}/reveal`)
      .set(admin.auth)
      .send({ reason: 'callback' })
      .expect(200);
    const all = JSON.stringify(await AuditLog.find().lean());
    expect(all).not.toContain('meera.k');
    expect(all).not.toContain(ADULT_DOB);
  });
});
