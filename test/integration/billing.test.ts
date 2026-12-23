import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices, type Adapters, type Services } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { ADMOB_TEST_UNITS } from '../../src/modules/billing/ads.js';
import {
  AdCredit,
  BillingCounter,
  BillingCustomer,
  BillingEvent,
  EntitlementGrant,
  Payment,
  Subscription,
} from '../../src/modules/billing/billing.models.js';
import { UnconfiguredPlayPublisher } from '../../src/modules/billing/play.js';
import { User } from '../../src/modules/users/user.model.js';
import {
  ADULT_DOB,
  CURRENT_CONSENTS,
  testAdapters,
  testServicesEnv,
} from '../helpers/auth-fixtures.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';
import {
  FAKE_KEY_ID,
  FAKE_KEY_SECRET,
  FAKE_WEBHOOK_SECRET,
  fakeAdMob,
  FakePlay,
  FakeRazorpay,
  fakeRtdn,
  rtdnBody,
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
];
const BILLING_MODELS = [
  Subscription,
  Payment,
  BillingEvent,
  EntitlementGrant,
  BillingCustomer,
  AdCredit,
  BillingCounter,
] as unknown as mongoose.Model<object>[];

const DAY = 86_400_000;
let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let razorpay: FakeRazorpay;
let play: FakePlay;
let rtdn: Awaited<ReturnType<typeof fakeRtdn>>;
let admob: ReturnType<typeof fakeAdMob>;
let clockOffsetMs = 0;
const now = () => new Date(Date.now() + clockOffsetMs);

function rebuild(
  overrides: Partial<Adapters> = {},
  envOverrides: Partial<ReturnType<typeof testServicesEnv>> = {},
) {
  services = buildServices(
    testServicesEnv({
      RAZORPAY_KEY_ID: FAKE_KEY_ID,
      RAZORPAY_KEY_SECRET: FAKE_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET,
      ...envOverrides,
    }),
    silentLogger,
    testAdapters({
      razorpay,
      play,
      rtdn: rtdn.verifier,
      admobKeys: admob.keys,
      clock: now,
      ...overrides,
    }),
  );
  app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_billing_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  rtdn = await fakeRtdn();
  admob = fakeAdMob();
}, 180_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of BILLING_MODELS) await model.deleteMany({});
  await User.deleteMany({});
  await db.collection('system_config').deleteMany({ key: /^billing\./ });
  clockOffsetMs = 0;
  razorpay = new FakeRazorpay();
  razorpay.now = now;
  play = new FakePlay();
  rebuild();
  await services.billing.ensureRazorpayPlans();
});

const PASSWORD = 'correct horse battery';
let emailSeq = 0;
async function signUp() {
  emailSeq++;
  const email = `buyer${emailSeq}@example.com`;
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

let idem = 0;
const key = () => `billing-test-${++idem}-${Date.now()}`;

/** Starts a web checkout and pays it; returns the subscription and payment ids. */
async function subscribe(user: Awaited<ReturnType<typeof signUp>>, planId = 'premium_monthly') {
  const created = await request(app)
    .post('/v1/billing/razorpay/subscriptions')
    .set(user.auth)
    .set('Idempotency-Key', key())
    .send({ planId });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const subscriptionId = created.body.subscriptionId as string;
  const payment = razorpay.pay(subscriptionId);
  const verified = await request(app)
    .post('/v1/billing/razorpay/verify')
    .set(user.auth)
    .send({
      razorpay_payment_id: payment.id,
      razorpay_subscription_id: subscriptionId,
      razorpay_signature: FakeRazorpay.checkoutSignature(payment.id, subscriptionId),
    });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  return { subscriptionId, paymentId: payment.id, entitlement: verified.body };
}

function sendWebhook(
  delivery: { body: string; signature: string },
  eventId = `evt_${Math.random().toString(36).slice(2)}`,
) {
  return request(app)
    .post('/v1/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', delivery.signature)
    .set('X-Razorpay-Event-Id', eventId)
    .send(delivery.body);
}

interface EntitlementBody {
  tier: string;
  source: string | null;
  status: string | null;
  planId: string | null;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  graceUntil: string;
  playAccountId: string;
  pendingCheckout: unknown;
  features: Record<string, unknown>;
}
const entitlementOf = async (user: { auth: Record<string, string> }) =>
  (await request(app).get('/v1/billing/entitlement').set(user.auth).expect(200))
    .body as EntitlementBody;

// --------------------------------------------------------------------------------------------

describe('migration 20270101000000-billing', () => {
  it('declares the same indexes as the models, and down refuses to drop payment records', async () => {
    for (const model of BILLING_MODELS) {
      const diff = await model.diffIndexes();
      expect(diff, model.collection.collectionName).toEqual({ toDrop: [], toCreate: [] });
    }
    await Payment.create({
      provider: 'razorpay',
      externalId: 'pay_keep',
      planId: 'premium_monthly',
      amountPaise: 2_900,
      currency: 'INR',
      status: 'captured',
      paidAt: new Date(),
    });
    await expect((await loadMigration('20270101000000-billing.js')).down(db)).rejects.toThrow(
      /Refusing/,
    );
  });
});

describe('plans, free tier and ads', () => {
  it('lists ₹29 monthly and ₹249 yearly, honest about AI being off', async () => {
    const res = await request(app).get('/v1/billing/plans').expect(200);
    expect(res.headers['cache-control']).toContain('public');
    const [monthly, yearly] = res.body.plans;
    expect(monthly).toMatchObject({
      id: 'premium_monthly',
      amountPaise: 2_900,
      perMonthPaise: 2_900,
    });
    expect(yearly).toMatchObject({ id: 'premium_yearly', amountPaise: 24_900, savingsPercent: 28 });
    expect(monthly.providers).toEqual({
      razorpay: { available: true },
      play: { available: true, productId: 'nutrix_premium', basePlanId: 'monthly' },
    });
    const benefits = Object.fromEntries(
      res.body.benefits.map((b: { key: string; available: boolean }) => [b.key, b.available]),
    );
    expect(benefits).toMatchObject({ ad_free: true, ai_coach: false, weekly_ai_analysis: false });
  });

  it('starts everyone on free, with ads (Google test units) and free AI limits', async () => {
    const user = await signUp();
    const e = await entitlementOf(user);
    expect(e).toMatchObject({ tier: 'free', source: null, status: null, pendingCheckout: null });
    expect(e.features).toEqual({
      adFree: false,
      aiCoachDailyMessages: 10,
      aiCoachMonthlyMessages: null,
      aiMealPlansPerWeek: 1,
      aiWorkoutPlansPerWeek: 1,
      weeklyAiAnalysis: false,
    });
    expect(e.playAccountId).toMatch(/^[0-9a-f]{64}$/);
    // Stable per account.
    expect((await entitlementOf(user)).playAccountId).toBe(e.playAccountId);

    const me = await request(app).get('/v1/me').set(user.auth).expect(200);
    expect(me.body.entitlement).toEqual({
      tier: 'free',
      status: null,
      planId: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });

    const ads = await request(app).get('/v1/ads/config').set(user.auth).expect(200);
    expect(ads.body).toMatchObject({
      enabled: true,
      reason: null,
      testMode: true,
      nonPersonalizedOnly: true,
      frequency: { interstitials: false, maxPerScreen: 1 },
      rewarded: { enabled: false, unitId: null },
    });
    expect(ads.body.placements.today_banner).toEqual({
      enabled: true,
      format: 'banner',
      unitId: ADMOB_TEST_UNITS.banner,
    });
    expect(ads.body.blockedScreens).toEqual(
      expect.arrayContaining(['workout_session', 'onboarding', 'health', 'coach', 'privacy']),
    );
    // Without signing in: same default.
    expect((await request(app).get('/v1/ads/config').expect(200)).body.enabled).toBe(true);
  });

  it('turns ads off when disabled, and refuses Google test units in production', async () => {
    rebuild({}, { ADS_ENABLED: false });
    expect((await request(app).get('/v1/ads/config').expect(200)).body.reason).toBe('disabled');
    rebuild({}, { NODE_ENV: 'production' });
    const prod = await request(app).get('/v1/ads/config').expect(200);
    expect(prod.body).toMatchObject({ enabled: false, reason: 'not_configured' });
    expect(prod.body.placements.today_banner.unitId).toBeNull();
  });
});

describe('Razorpay plans setup', () => {
  it('creates missing plans once, finds them afterwards, and stores ids per mode', async () => {
    expect(razorpay.plans.size).toBe(2);
    const again = await services.billing.ensureRazorpayPlans();
    expect(Object.values(again.plans).every((p) => !p.created)).toBe(true);
    expect(razorpay.plans.size).toBe(2);
    const stored = await db
      .collection('system_config')
      .findOne({ key: 'billing.razorpay.plans.test' });
    expect(Object.keys(stored?.value as object).sort()).toEqual([
      'premium_monthly',
      'premium_yearly',
    ]);
    expect([...razorpay.plans.values()].map((p) => p.item.amount).sort((a, b) => a - b)).toEqual([
      2_900, 24_900,
    ]);
  });

  it('says so when plans are missing, and when Razorpay is not configured at all', async () => {
    await db.collection('system_config').deleteMany({ key: /^billing\./ });
    const user = await signUp();
    const res = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(503);
    expect(res.body.detail).toMatch(/billing:razorpay:plans/);

    rebuild({ razorpay: null }, { RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined });
    const plans = await request(app).get('/v1/billing/plans').expect(200);
    expect(plans.body.plans[0].providers.razorpay.available).toBe(false);
    const later = await signUp(); // new services sign tokens with new keys
    await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(later.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(503);
  });
});

describe('web checkout (Razorpay)', () => {
  it('creates a subscription, verifies the signed payment and grants Premium', async () => {
    const user = await signUp();
    const k = key();
    const first = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', k)
      .send({ planId: 'premium_monthly' })
      .expect(201);
    expect(first.body).toMatchObject({
      keyId: FAKE_KEY_ID,
      name: 'NutriX',
      prefill: { email: user.email },
      notes: { nutrix_plan_id: 'premium_monthly' },
    });
    expect(first.body.subscriptionId).toMatch(/^sub_/);
    // A retry with the same key replays; a new attempt reuses the unpaid subscription.
    const replay = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', k)
      .send({ planId: 'premium_monthly' })
      .expect(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const again = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(201);
    expect(again.body.subscriptionId).toBe(first.body.subscriptionId);
    expect(razorpay.subs.size).toBe(1);

    const pending = await entitlementOf(user);
    expect(pending).toMatchObject({
      tier: 'free',
      pendingCheckout: { subscriptionId: first.body.subscriptionId, planId: 'premium_monthly' },
    });

    const payment = razorpay.pay(first.body.subscriptionId);
    await request(app)
      .post('/v1/billing/razorpay/verify')
      .set(user.auth)
      .send({
        razorpay_payment_id: payment.id,
        razorpay_subscription_id: first.body.subscriptionId,
        razorpay_signature: 'a'.repeat(64),
      })
      .expect(400)
      .expect((r) => {
        expect(r.body.code).toBe('INVALID_SIGNATURE');
      });

    const ok = await request(app)
      .post('/v1/billing/razorpay/verify')
      .set(user.auth)
      .send({
        razorpay_payment_id: payment.id,
        razorpay_subscription_id: first.body.subscriptionId,
        razorpay_signature: FakeRazorpay.checkoutSignature(payment.id, first.body.subscriptionId),
      })
      .expect(200);
    expect(ok.body).toMatchObject({
      tier: 'premium',
      source: 'razorpay',
      status: 'active',
      planId: 'premium_monthly',
      cancelAtPeriodEnd: false,
      pendingCheckout: null,
      features: { adFree: true, aiCoachDailyMessages: 30, weeklyAiAnalysis: true },
    });
    expect(new Date(ok.body.currentPeriodEnd).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);

    // Premium shows everywhere: /me, ads off, AI quotas on the premium table.
    const me = await request(app).get('/v1/me').set(user.auth).expect(200);
    expect(me.body.entitlement).toMatchObject({ tier: 'premium', status: 'active' });
    const ads = await request(app).get('/v1/ads/config').set(user.auth).expect(200);
    expect(ads.body).toMatchObject({ enabled: false, reason: 'premium' });
    expect((await services.aiQuota.status(user.userId)).tier).toBe('premium');

    const payments = await request(app).get('/v1/billing/payments').set(user.auth).expect(200);
    expect(payments.body.items).toHaveLength(1);
    expect(payments.body.items[0]).toMatchObject({
      provider: 'razorpay',
      amountPaise: 2_900,
      status: 'captured',
      method: 'upi',
      receiptAvailable: true,
    });
    expect(payments.body.items[0].receiptNumber).toMatch(/^NX-\d{4}-000001$/);

    // Already Premium: no second subscription.
    await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_yearly' })
      .expect(409)
      .expect((r) => {
        expect(r.body.code).toBe('ALREADY_SUBSCRIBED');
      });
  });

  it('never lets one account confirm another account’s subscription', async () => {
    const owner = await signUp();
    const other = await signUp();
    const created = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(owner.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_yearly' })
      .expect(201);
    const payment = razorpay.pay(created.body.subscriptionId);
    await request(app)
      .post('/v1/billing/razorpay/verify')
      .set(other.auth)
      .send({
        razorpay_payment_id: payment.id,
        razorpay_subscription_id: created.body.subscriptionId,
        razorpay_signature: FakeRazorpay.checkoutSignature(payment.id, created.body.subscriptionId),
      })
      .expect(404);
    expect((await entitlementOf(other)).tier).toBe('free');
    await request(app)
      .get('/v1/billing/payments')
      .set(other.auth)
      .expect(200)
      .expect((r) => {
        expect(r.body.items).toEqual([]);
      });
  });

  it('confirms a paid checkout by polling the entitlement when no webhook arrives', async () => {
    const user = await signUp();
    const created = await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(201);
    razorpay.pay(created.body.subscriptionId);
    clockOffsetMs = 20_000; // past the polling back-off
    expect(await entitlementOf(user)).toMatchObject({ tier: 'premium', status: 'active' });
  });

  it('reports a provider outage without charging and recovers on retry', async () => {
    const user = await signUp();
    razorpay.failNext = 1;
    await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(502)
      .expect((r) => {
        expect(r.body.code).toBe('PAYMENT_PROVIDER_ERROR');
      });
    expect(razorpay.subs.size).toBe(0);
    await subscribe(user);
    expect((await entitlementOf(user)).tier).toBe('premium');
  });
});

describe('Razorpay webhooks', () => {
  it('rejects bad signatures and handles renewals once, whatever the delivery order', async () => {
    const user = await signUp();
    const { subscriptionId } = await subscribe(user);

    const forged = razorpay.webhook('subscription.charged', subscriptionId);
    await sendWebhook({ body: forged.body, signature: 'f'.repeat(64) }).expect(400);

    // Renewal: subscription.charged with the new payment.
    clockOffsetMs = 30 * DAY;
    const renewal = razorpay.renew(subscriptionId);
    const charged = razorpay.webhook('subscription.charged', subscriptionId, renewal.id);
    const first = await sendWebhook(charged, 'evt_renew_1').expect(200);
    expect(first.body.status).toBe('processed');
    const dup = await sendWebhook(charged, 'evt_renew_1').expect(200);
    expect(dup.body.status).toBe('duplicate');
    expect(await Payment.countDocuments({ userId: new mongoose.Types.ObjectId(user.userId) })).toBe(
      2,
    );
    const e = await entitlementOf(user);
    expect(e.status).toBe('active');
    expect(new Date(e.currentPeriodEnd).getTime()).toBeGreaterThan(now().getTime() + 29 * DAY);

    // An old "pending" event delivered late: state comes from a fresh fetch, so still active.
    await sendWebhook(razorpay.webhook('subscription.pending', subscriptionId), 'evt_late').expect(
      200,
    );
    expect((await entitlementOf(user)).status).toBe('active');

    // Every captured payment gets its own receipt number (the counter restarts each year).
    const receipts = (await Payment.find({}, { receiptNumber: 1 }).sort({ paidAt: 1 }).lean()).map(
      (p) => p.receiptNumber,
    );
    expect(new Set(receipts).size).toBe(2);
    for (const r of receipts) expect(r).toMatch(/^NX-\d{4}-\d{6}$/);
  });

  it('keeps access for 3 days after a failed renewal, then puts the account on hold', async () => {
    const user = await signUp();
    const { subscriptionId } = await subscribe(user);
    const periodEnd = new Date((await entitlementOf(user)).currentPeriodEnd).getTime();

    clockOffsetMs = periodEnd - Date.now() + 60_000;
    const failed = razorpay.failRenewal(subscriptionId);
    // payment.failed carries only the payment; the subscription is found through its invoice.
    const delivery = razorpay.webhook('payment.failed', null, failed.id);
    await sendWebhook(delivery)
      .expect(200)
      .expect((r) => {
        expect(r.body.status).toBe('processed');
      });
    const grace = await entitlementOf(user);
    expect(grace).toMatchObject({ tier: 'premium', status: 'grace' });
    // Three days from when the renewal failed.
    expect(
      Math.abs(new Date(grace.graceUntil).getTime() - (now().getTime() + 3 * DAY)),
    ).toBeLessThan(5_000);
    const failedRecord = await Payment.findOne({ externalId: failed.id }).lean();
    expect(failedRecord).toMatchObject({ status: 'failed', receiptNumber: null });
    expect(failedRecord?.failureReason).toMatch(/declined/);

    razorpay.setStatus(subscriptionId, 'halted');
    await sendWebhook(razorpay.webhook('subscription.halted', subscriptionId)).expect(200);
    expect((await entitlementOf(user)).status).toBe('grace');

    clockOffsetMs = periodEnd - Date.now() + 3 * DAY + 10 * 60_000;
    await sendWebhook(razorpay.webhook('subscription.halted', subscriptionId)).expect(200);
    expect(await entitlementOf(user)).toMatchObject({ tier: 'free', status: 'on_hold' });

    // Payment method fixed: Razorpay charges and resumes.
    razorpay.renew(subscriptionId);
    await sendWebhook(razorpay.webhook('subscription.activated', subscriptionId)).expect(200);
    expect(await entitlementOf(user)).toMatchObject({
      tier: 'premium',
      status: 'active',
      graceUntil: null,
    });
  });

  it('retries a delivery that failed half-way, and ignores events about unknown subscriptions', async () => {
    const user = await signUp();
    const { subscriptionId } = await subscribe(user);
    razorpay.setStatus(subscriptionId, 'paused');
    const paused = razorpay.webhook('subscription.paused', subscriptionId);
    razorpay.failNext = 1;
    await sendWebhook(paused, 'evt_paused').expect(500);
    expect((await BillingEvent.findOne({ eventId: 'evt_paused' }).lean())?.state).toBe('failed');
    await sendWebhook(paused, 'evt_paused')
      .expect(200)
      .expect((r) => {
        expect(r.body.status).toBe('processed');
      });
    expect(await entitlementOf(user)).toMatchObject({ tier: 'free', status: 'paused' });

    razorpay.setStatus(subscriptionId, 'active');
    await sendWebhook(razorpay.webhook('subscription.resumed', subscriptionId)).expect(200);
    expect((await entitlementOf(user)).tier).toBe('premium');

    const stranger = await razorpay.createSubscription({
      planId: [...razorpay.plans.keys()][0]!,
      totalCount: 12,
      expireBy: new Date(),
      notes: {},
    });
    const res = await sendWebhook(razorpay.webhook('subscription.activated', stranger.id)).expect(
      200,
    );
    expect(res.body.status).toBe('ignored');
  });

  it('answers 503 when no webhook secret is configured', async () => {
    rebuild({}, { RAZORPAY_WEBHOOK_SECRET: undefined });
    await sendWebhook({ body: '{}', signature: 'a'.repeat(64) }).expect(503);
  });
});

describe('cancelling, reconciling, refunds and grants', () => {
  it('cancels at the end of the paid period and keeps access until then', async () => {
    const user = await signUp();
    const { subscriptionId } = await subscribe(user);
    const res = await request(app)
      .post('/v1/billing/razorpay/cancel')
      .set(user.auth)
      .send({})
      .expect(200);
    expect(res.body).toMatchObject({ tier: 'premium', status: 'active', cancelAtPeriodEnd: true });
    expect(razorpay.cancels).toEqual([{ id: subscriptionId, atCycleEnd: true }]);

    // The period ends; Razorpay marks it cancelled.
    const end = new Date(res.body.currentPeriodEnd).getTime();
    razorpay.setStatus(subscriptionId, 'cancelled');
    await sendWebhook(razorpay.webhook('subscription.cancelled', subscriptionId)).expect(200);
    expect((await entitlementOf(user)).status).toBe('cancelled');
    clockOffsetMs = end - Date.now() + 1_000;
    expect(await entitlementOf(user)).toMatchObject({ tier: 'free', status: 'expired' });
    // Nothing left to cancel.
    await request(app).post('/v1/billing/razorpay/cancel').set(user.auth).send({}).expect(404);
  });

  it('reconciles renewals that no webhook reported', async () => {
    const user = await signUp();
    const { subscriptionId } = await subscribe(user);
    clockOffsetMs = 30 * DAY;
    razorpay.renew(subscriptionId);
    clockOffsetMs = 30 * DAY + 2 * 60_000;
    const result = await services.billing.reconcile();
    expect(result).toEqual({ checked: 1, failed: 0 });
    expect(await Payment.countDocuments({ subscriptionId: { $ne: null } })).toBe(2);
    const e = await entitlementOf(user);
    expect(new Date(e.currentPeriodEnd).getTime()).toBeGreaterThan(now().getTime() + 29 * DAY);
  });

  it('expires abandoned checkouts instead of polling them forever', async () => {
    const user = await signUp();
    await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(201);
    clockOffsetMs = 3 * DAY;
    await services.billing.reconcile();
    expect((await Subscription.findOne({}).lean())?.status).toBe('expired');
    expect((await entitlementOf(user)).pendingCheckout).toBeNull();
  });

  it('refunds a payment through Razorpay (admin), idempotently with refund webhooks', async () => {
    const user = await signUp();
    const { paymentId } = await subscribe(user);
    const record = await Payment.findOne({ externalId: paymentId }).lean();
    const partial = await services.billing.refund(record!._id.toHexString(), {
      amountPaise: 900,
      reason: 'goodwill',
      actor: 'staff:1',
    });
    expect(partial).toMatchObject({ status: 'partially_refunded', refundedPaise: 900 });
    await sendWebhook(
      razorpay.webhook('refund.processed', null, undefined, {
        refund: { entity: { payment_id: paymentId, amount: 900 } },
      }),
    ).expect(200);
    const full = await services.billing.refund(record!._id.toHexString(), {
      reason: 'rest',
      actor: 'staff:1',
    });
    expect(full).toMatchObject({ status: 'refunded', refundedPaise: 2_900 });
    await expect(
      services.billing.refund(record!._id.toHexString(), { reason: 'again', actor: 'staff:1' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('grants and revokes Premium for support cases', async () => {
    const user = await signUp();
    const grant = await services.billing.grant(user.userId, {
      days: 14,
      reason: 'beta tester',
      grantedBy: 'staff:1',
    });
    expect(await entitlementOf(user)).toMatchObject({
      tier: 'premium',
      source: 'grant',
      planId: null,
    });
    await services.billing.revokeGrant(grant._id.toHexString());
    expect((await entitlementOf(user)).tier).toBe('free');
  });
});

describe('receipts', () => {
  it('renders a receipt PDF for the owner only, in English or Hindi', async () => {
    const user = await signUp();
    const other = await signUp();
    await subscribe(user);
    const [payment] = (await request(app).get('/v1/billing/payments').set(user.auth)).body.items;
    for (const lang of ['en', 'hi']) {
      const pdf = await request(app)
        .get(`/v1/billing/payments/${payment.id as string}/receipt.pdf`)
        .set(user.auth)
        .set('Accept-Language', lang)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            cb(null, Buffer.concat(chunks));
          });
        })
        .expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.headers['content-disposition']).toContain('nutrix-receipt-NX-');
      expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    }
    await request(app)
      .get(`/v1/billing/payments/${payment.id as string}/receipt.pdf`)
      .set(other.auth)
      .expect(404);
  });
});

describe('Google Play', () => {
  const token = (n: number) => `play-token-${n}-${'x'.repeat(40)}`;

  it('answers 503 for purchases and notifications while Play is not configured', async () => {
    rebuild({ play: new UnconfiguredPlayPublisher('in.nutrix.app') });
    const user = await signUp();
    await request(app)
      .post('/v1/billing/play/purchases')
      .set(user.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: token(0) })
      .expect(503);
    await request(app).post('/v1/webhooks/play-rtdn').send(rtdnBody({})).expect(503);
    expect(
      (await request(app).get('/v1/billing/plans')).body.plans[0].providers.play.available,
    ).toBe(false);
  });

  it('verifies, acknowledges and records a purchase, and refuses it for another account', async () => {
    const user = await signUp();
    const accountId = (await entitlementOf(user)).playAccountId;
    play.buy(token(1), { accountId, basePlanId: 'yearly' });
    const res = await request(app)
      .post('/v1/billing/play/purchases')
      .set(user.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: token(1) })
      .expect(200);
    expect(res.body).toMatchObject({
      tier: 'premium',
      source: 'play',
      status: 'active',
      planId: 'premium_yearly',
    });
    expect(play.acknowledged).toEqual([token(1)]);
    // Reporting it again (app restart, restore) changes nothing.
    await request(app)
      .post('/v1/billing/play/purchases')
      .set(user.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: token(1) })
      .expect(200);
    expect(play.acknowledged).toHaveLength(1);
    const payments = (await request(app).get('/v1/billing/payments').set(user.auth)).body.items;
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      provider: 'play',
      amountPaise: 24_900,
      receiptAvailable: false,
    });
    // A web subscription on top is refused.
    await request(app)
      .post('/v1/billing/razorpay/subscriptions')
      .set(user.auth)
      .set('Idempotency-Key', key())
      .send({ planId: 'premium_monthly' })
      .expect(409);

    const thief = await signUp();
    await request(app)
      .post('/v1/billing/play/purchases')
      .set(thief.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: token(1) })
      .expect(409)
      .expect((r) => {
        expect(r.body.code).toBe('PURCHASE_IN_USE');
      });
    // A token bought for another account id, reported first by someone else.
    play.buy(token(2), { accountId });
    await request(app)
      .post('/v1/billing/play/purchases')
      .set(thief.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: token(2) })
      .expect(409);
    expect((await entitlementOf(thief)).tier).toBe('free');

    await request(app)
      .post('/v1/billing/play/purchases')
      .set(user.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: 'unknown-token-xxxxxxxx' })
      .expect(400);
  });

  it('follows every subscription notification by re-fetching the purchase', async () => {
    const user = await signUp();
    const accountId = (await entitlementOf(user)).playAccountId;
    play.buy(token(3), { accountId });
    await request(app)
      .post('/v1/billing/play/purchases')
      .set(user.auth)
      .send({ productId: 'nutrix_premium', purchaseToken: token(3) })
      .expect(200);
    const push = async (notificationType: number) => {
      const res = await request(app)
        .post('/v1/webhooks/play-rtdn')
        .set('Authorization', `Bearer ${await rtdn.token()}`)
        .send(
          rtdnBody({
            version: '1.0',
            packageName: 'in.nutrix.app',
            eventTimeMillis: String(Date.now()),
            subscriptionNotification: {
              version: '1.0',
              notificationType,
              purchaseToken: token(3),
              subscriptionId: 'nutrix_premium',
            },
          }),
        );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return entitlementOf(user);
    };
    const future = (days: number) => new Date(Date.now() + days * DAY);
    const steps: [number, object, object][] = [
      [
        2,
        {
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          latestOrderId: 'GPA.renew-1',
          expiry: future(60),
        },
        { tier: 'premium', status: 'active' },
      ],
      [
        6,
        { subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', expiry: future(3) },
        { tier: 'premium', status: 'grace' },
      ],
      [
        5,
        { subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD', expiry: future(-1) },
        { tier: 'free', status: 'on_hold' },
      ],
      [
        1,
        {
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          latestOrderId: 'GPA.recovered',
          expiry: future(30),
        },
        { tier: 'premium', status: 'active' },
      ],
      [11, { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' }, { tier: 'premium' }],
      [
        10,
        { subscriptionState: 'SUBSCRIPTION_STATE_PAUSED', expiry: future(-1) },
        { tier: 'free', status: 'paused' },
      ],
      [
        7,
        { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', expiry: future(30) },
        { tier: 'premium', status: 'active' },
      ],
      [19, { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' }, { tier: 'premium' }],
      [8, { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' }, { tier: 'premium' }],
      [
        9,
        { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', expiry: future(45) },
        { tier: 'premium' },
      ],
      [
        3,
        { subscriptionState: 'SUBSCRIPTION_STATE_CANCELED', autoRenew: false },
        { tier: 'premium', status: 'cancelled', cancelAtPeriodEnd: true },
      ],
      [
        13,
        { subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED', expiry: future(-1) },
        { tier: 'free', status: 'expired' },
      ],
      [
        7,
        { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', expiry: future(30), autoRenew: true },
        { tier: 'premium', status: 'active' },
      ],
      [
        12,
        { subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED', expiry: future(-0.01) },
        { tier: 'free', status: 'expired' },
      ],
    ];
    for (const [type, change, expected] of steps) {
      play.update(token(3), change);
      expect(await push(type), `notification ${type}`).toMatchObject(expected);
    }
    // Renewal and recovery orders were recorded once each.
    const orders = (await Payment.find({ provider: 'play' }).lean())
      .map((p) => p.externalId)
      .sort();
    expect(orders).toEqual(['GPA.order-3', 'GPA.recovered', 'GPA.renew-1']);
  });

  it('checks the push token, de-duplicates messages and handles upgrades and unknown tokens', async () => {
    const user = await signUp();
    const accountId = (await entitlementOf(user)).playAccountId;
    const body = (purchaseToken: string, notificationType = 4) =>
      rtdnBody({
        packageName: 'in.nutrix.app',
        subscriptionNotification: { notificationType, purchaseToken },
      });

    await request(app)
      .post('/v1/webhooks/play-rtdn')
      .send(body(token(4)))
      .expect(401);
    await request(app)
      .post('/v1/webhooks/play-rtdn')
      .set(
        'Authorization',
        `Bearer ${await rtdn.token({ email: 'someone@else.iam.gserviceaccount.com' })}`,
      )
      .send(body(token(4)))
      .expect(401);

    // Notification arrives before the app reports the purchase: matched by account id.
    play.buy(token(4), { accountId });
    const msg = body(token(4));
    const auth = { Authorization: `Bearer ${await rtdn.token()}` };
    const first = await request(app).post('/v1/webhooks/play-rtdn').set(auth).send(msg).expect(200);
    expect(first.body.status).toBe('processed');
    const dup = await request(app).post('/v1/webhooks/play-rtdn').set(auth).send(msg).expect(200);
    expect(dup.body.status).toBe('duplicate');
    expect((await entitlementOf(user)).tier).toBe('premium');
    expect(play.acknowledged).toEqual([token(4)]);

    // Upgrade monthly → yearly: the new purchase links the old one, which is replaced.
    play.buy(token(5), { accountId, basePlanId: 'yearly', linkedPurchaseToken: token(4) });
    play.update(token(4), { subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' });
    await request(app)
      .post('/v1/webhooks/play-rtdn')
      .set(auth)
      .send(body(token(5)))
      .expect(200);
    const subs = await Subscription.find({ provider: 'play' }).sort({ createdAt: 1 }).lean();
    expect(subs.map((s) => s.status)).toEqual(['replaced', 'active']);
    expect(await entitlementOf(user)).toMatchObject({ tier: 'premium', planId: 'premium_yearly' });

    // Someone else's package, test notifications and tokens nobody owns are acknowledged and ignored.
    const other = await request(app)
      .post('/v1/webhooks/play-rtdn')
      .set(auth)
      .send(
        rtdnBody({
          packageName: 'com.example.other',
          subscriptionNotification: { notificationType: 4, purchaseToken: token(6) },
        }),
      )
      .expect(200);
    expect(other.body.status).toBe('ignored');
    const test = await request(app)
      .post('/v1/webhooks/play-rtdn')
      .set(auth)
      .send(rtdnBody({ packageName: 'in.nutrix.app', testNotification: { version: '1.0' } }))
      .expect(200);
    expect(test.body.status).toBe('ignored');
    play.buy(token(7), {});
    const orphan = await request(app)
      .post('/v1/webhooks/play-rtdn')
      .set(auth)
      .send(body(token(7)))
      .expect(200);
    expect(orphan.body.status).toBe('ignored');

    // A refund (voided purchase) marks the order refunded.
    const order = await Payment.findOne({ provider: 'play', externalId: 'GPA.order-5' }).lean();
    expect(order).not.toBeNull();
    play.update(token(5), { subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' });
    await request(app)
      .post('/v1/webhooks/play-rtdn')
      .set(auth)
      .send(
        rtdnBody({
          packageName: 'in.nutrix.app',
          voidedPurchaseNotification: {
            purchaseToken: token(5),
            orderId: order!.externalId,
            refundType: 1,
          },
        }),
      )
      .expect(200);
    expect((await Payment.findById(order!._id).lean())?.status).toBe('refunded');
  });
});

describe('rewarded ads (AdMob SSV)', () => {
  it('verifies the signature, and only credits when rewards are switched on', async () => {
    const user = await signUp();
    const query = (tx: string) =>
      admob.callback({
        ad_network: '5450213213286189855',
        ad_unit: '5224354917',
        reward_amount: '1',
        reward_item: 'coach_message',
        timestamp: String(Date.now()),
        transaction_id: tx,
        user_id: user.userId,
      });
    const off = await request(app)
      .get(`/v1/webhooks/admob-ssv?${query('tx-1')}`)
      .expect(200);
    expect(off.body.status).toBe('ignored');
    expect(await AdCredit.countDocuments()).toBe(0);

    const tampered = query('tx-2').replace('reward_amount=1', 'reward_amount=99');
    await request(app).get(`/v1/webhooks/admob-ssv?${tampered}`).expect(400);
    await request(app).get('/v1/webhooks/admob-ssv?transaction_id=x').expect(400);

    rebuild({}, { ADS_REWARDED_ENABLED: true });
    const ok = await request(app)
      .get(`/v1/webhooks/admob-ssv?${query('tx-3')}`)
      .expect(200);
    expect(ok.body.status).toBe('credited');
    const again = await request(app)
      .get(`/v1/webhooks/admob-ssv?${query('tx-3')}`)
      .expect(200);
    expect(again.body.status).toBe('duplicate');
    expect(await services.adRewards.balance(user.userId)).toBe(1);
  });
});

describe('account deletion', () => {
  it('stops web renewals when deletion is requested, and erases billing links on erasure', async () => {
    const user = await signUp();
    const { subscriptionId } = await subscribe(user);
    await services.billing.grant(user.userId, { days: 7, reason: 'test', grantedBy: 'staff:1' });
    await request(app)
      .post('/v1/privacy/deletion')
      .set(user.auth)
      .send({ password: PASSWORD })
      .expect(202);
    expect(razorpay.cancels).toEqual([{ id: subscriptionId, atCycleEnd: true }]);

    clockOffsetMs = 31 * DAY;
    const run = await services.privacy.runErasure(10);
    expect(run).toEqual({ erased: 1, failed: 0 });
    // Anything that could still charge was cancelled outright.
    expect(razorpay.cancels.at(-1)).toEqual({ id: subscriptionId, atCycleEnd: false });

    const uid = new mongoose.Types.ObjectId(user.userId);
    for (const model of [Subscription, Payment, EntitlementGrant, BillingCustomer, AdCredit]) {
      expect(
        await (model as unknown as mongoose.Model<object>).countDocuments({ userId: uid }),
      ).toBe(0);
    }
    // Payment records stay for accounting, unlinked from the person.
    const kept = await Payment.findOne({}).lean();
    expect(kept).toMatchObject({ userId: null, amountPaise: 2_900 });
    expect(kept?.subjectHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await Subscription.findOne({}).lean())?.purchaseToken).toBeNull();
  });
});
