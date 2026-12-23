import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { verifySsv } from '../../src/modules/billing/ads.js';
import { featuresFor, planForPlay } from '../../src/modules/billing/billing.plans.js';
import {
  mapPlayPurchase,
  mapRazorpaySubscription,
} from '../../src/modules/billing/billing.service.js';
import { computeEntitlement } from '../../src/modules/billing/entitlement.service.js';
import type { PlaySubscriptionState } from '../../src/modules/billing/play.js';
import {
  verifySubscriptionPaymentSignature,
  verifyWebhookSignature,
  type RazorpaySubscription,
} from '../../src/modules/billing/razorpay.js';
import { testJwtPrivateKey } from '../helpers/auth-fixtures.js';
import { fakeAdMob } from '../support/billing.js';

const DAY = 86_400_000;
const NOW = new Date('2027-03-10T10:00:00Z');
const unix = (d: Date) => Math.floor(d.getTime() / 1000);
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const rzp = (status: RazorpaySubscription['status'], extra: Partial<RazorpaySubscription> = {}) =>
  ({
    id: 'sub_TEST0000000001',
    plan_id: 'plan_TEST',
    status,
    current_start: unix(at(-10)),
    current_end: unix(at(20)),
    ended_at: null,
    paid_count: 1,
    notes: {},
    ...extra,
  }) as RazorpaySubscription;

describe('mapRazorpaySubscription', () => {
  const prior = {
    planId: 'premium_monthly' as const,
    cancelAtPeriodEnd: false,
    graceUntil: null,
    startedAt: null,
  };
  it.each([
    ['created', 'pending'],
    ['active', 'active'],
    ['pending', 'grace'],
    ['halted', 'grace'],
    ['paused', 'paused'],
    ['cancelled', 'cancelled'],
    ['completed', 'expired'],
    ['expired', 'expired'],
  ] as const)('%s → %s', (status, expected) => {
    expect(mapRazorpaySubscription(rzp(status), prior, true, at(-10), NOW).status).toBe(expected);
  });

  it('treats authenticated as active only once the first charge is captured', () => {
    const unpaid = rzp('authenticated', { paid_count: 0, current_start: null, current_end: null });
    expect(mapRazorpaySubscription(unpaid, prior, false, null, NOW).status).toBe('pending');
    const paid = mapRazorpaySubscription(unpaid, prior, true, NOW, NOW);
    expect(paid.status).toBe('active');
    // Cycle not filled in yet: derived from the payment.
    expect(paid.currentPeriodEnd?.getTime()).toBe(NOW.getTime() + 30 * DAY);
  });

  it('gives 3 days of grace after a failed renewal, then puts it on hold', () => {
    const failed = rzp('halted', { current_end: unix(at(-1)) });
    const first = mapRazorpaySubscription(failed, prior, true, at(-31), NOW);
    expect(first.graceUntil?.getTime()).toBe(NOW.getTime() + 3 * DAY);
    const kept = { ...prior, graceUntil: first.graceUntil };
    expect(mapRazorpaySubscription(failed, kept, true, at(-31), at(2)).status).toBe('grace');
    expect(mapRazorpaySubscription(failed, kept, true, at(-31), at(4)).status).toBe('on_hold');
  });

  it('notices a cancellation scheduled at the end of the cycle', () => {
    const sub = rzp('active', { has_scheduled_changes: true, end_at: unix(at(20)) });
    expect(mapRazorpaySubscription(sub, prior, true, at(-10), NOW)).toMatchObject({
      status: 'active',
      cancelAtPeriodEnd: true,
      autoRenewing: false,
    });
  });
});

describe('mapPlayPurchase', () => {
  const purchase = (subscriptionState: PlaySubscriptionState, autoRenewEnabled = true) => ({
    subscriptionState,
    startTime: at(-10).toISOString(),
    lineItems: [
      {
        productId: 'nutrix_premium',
        expiryTime: at(20).toISOString(),
        autoRenewingPlan: { autoRenewEnabled },
        offerDetails: { basePlanId: 'yearly' },
      },
    ],
  });
  it.each([
    ['SUBSCRIPTION_STATE_ACTIVE', 'active'],
    ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'grace'],
    ['SUBSCRIPTION_STATE_ON_HOLD', 'on_hold'],
    ['SUBSCRIPTION_STATE_PAUSED', 'paused'],
    ['SUBSCRIPTION_STATE_CANCELED', 'cancelled'],
    ['SUBSCRIPTION_STATE_EXPIRED', 'expired'],
    ['SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED', 'expired'],
    ['SUBSCRIPTION_STATE_PENDING', 'pending'],
    ['SUBSCRIPTION_STATE_UNSPECIFIED', 'pending'],
  ] as const)('%s → %s', (state, expected) => {
    const mapped = mapPlayPurchase(purchase(state));
    expect(mapped.status).toBe(expected);
    expect(mapped.planId).toBe('premium_yearly');
  });

  it('uses Play’s own grace period and auto-renew flag', () => {
    expect(mapPlayPurchase(purchase('SUBSCRIPTION_STATE_IN_GRACE_PERIOD')).graceUntil).toEqual(
      at(20),
    );
    expect(mapPlayPurchase(purchase('SUBSCRIPTION_STATE_ACTIVE', false)).cancelAtPeriodEnd).toBe(
      true,
    );
    expect(planForPlay('nutrix_premium', 'monthly')).toBe('premium_monthly');
    expect(planForPlay('something_else', 'monthly')).toBeNull();
  });
});

describe('computeEntitlement', () => {
  const sub = (status: string, extra: object = {}) =>
    ({
      provider: 'razorpay' as const,
      planId: 'premium_monthly' as const,
      status,
      currentPeriodEnd: at(20),
      cancelAtPeriodEnd: false,
      graceUntil: null,
      updatedAt: at(-1),
      ...extra,
    }) as Parameters<typeof computeEntitlement>[0][number];

  it('is free with nothing, and premium features only for premium', () => {
    expect(computeEntitlement([], [], NOW)).toMatchObject({
      tier: 'free',
      source: null,
      status: null,
    });
    expect(featuresFor('free')).toMatchObject({ adFree: false, weeklyAiAnalysis: false });
    expect(featuresFor('premium')).toMatchObject({ adFree: true, weeklyAiAnalysis: true });
  });

  it('picks the best active source: active over cancelled over grace', () => {
    const e = computeEntitlement(
      [
        sub('grace', { graceUntil: at(2), provider: 'play' }),
        sub('cancelled', { currentPeriodEnd: at(40) }),
        sub('active', { provider: 'play', planId: 'premium_yearly' }),
      ],
      [],
      NOW,
    );
    expect(e).toMatchObject({
      tier: 'premium',
      source: 'play',
      status: 'active',
      planId: 'premium_yearly',
    });
  });

  it('ends access when the period or grace runs out, and reports the latest state', () => {
    expect(
      computeEntitlement([sub('cancelled', { currentPeriodEnd: at(-1) })], [], NOW),
    ).toMatchObject({
      tier: 'free',
      status: 'expired',
    });
    expect(computeEntitlement([sub('grace', { graceUntil: at(-0.1) })], [], NOW)).toMatchObject({
      tier: 'free',
      status: 'on_hold',
    });
    // A stale "active" long past its period end (missed webhooks) does not grant forever.
    expect(computeEntitlement([sub('active', { currentPeriodEnd: at(-4) })], [], NOW).tier).toBe(
      'free',
    );
    expect(computeEntitlement([sub('active', { currentPeriodEnd: at(-1) })], [], NOW).tier).toBe(
      'premium',
    );
    expect(computeEntitlement([sub('pending'), sub('replaced')], [], NOW).status).toBeNull();
  });

  it('honours admin grants inside their window only', () => {
    const grant = { startsAt: at(-1), endsAt: at(5), revokedAt: null };
    expect(computeEntitlement([], [grant], NOW)).toMatchObject({
      tier: 'premium',
      source: 'grant',
    });
    expect(computeEntitlement([], [{ ...grant, revokedAt: NOW }], NOW).tier).toBe('free');
    expect(computeEntitlement([], [{ ...grant, endsAt: at(-0.5) }], NOW).tier).toBe('free');
  });
});

describe('Razorpay signatures', () => {
  const secret = 'unit-test-secret';
  it('verifies checkout and webhook HMACs and rejects anything else', () => {
    const good = createHmac('sha256', secret).update('pay_A|sub_B').digest('hex');
    const check = (subscriptionId: string, signature: string) =>
      verifySubscriptionPaymentSignature({
        paymentId: 'pay_A',
        subscriptionId,
        signature,
        keySecret: secret,
      });
    expect(check('sub_B', good)).toBe(true);
    expect(check('sub_C', good)).toBe(false);
    expect(check('sub_B', 'short')).toBe(false);
    const body = Buffer.from('{"event":"subscription.charged"}');
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
    expect(verifyWebhookSignature(Buffer.from('{"event":"x"}'), sig, secret)).toBe(false);
    expect(verifyWebhookSignature(body, '', secret)).toBe(false);
  });
});

describe('Razorpay environment checks', () => {
  const base = {
    MONGODB_URI: 'mongodb://localhost:27017',
    REDIS_URL: 'redis://localhost:6379',
    JWT_PRIVATE_KEY: testJwtPrivateKey(),
    DATA_ENCRYPTION_MASTER_KEY: randomBytes(32).toString('base64'),
    SMTP_URL: 'smtp://localhost:1025',
  };
  it('requires id and secret together, and refuses live keys outside production', () => {
    expect(loadEnv(base).RAZORPAY_KEY_ID).toBeUndefined();
    expect(() => loadEnv({ ...base, RAZORPAY_KEY_ID: 'rzp_test_ABCDEF123456' })).toThrow(
      /set both or neither/,
    );
    expect(() =>
      loadEnv({
        ...base,
        RAZORPAY_KEY_ID: 'rzp_live_ABCDEF123456',
        RAZORPAY_KEY_SECRET: 'x'.repeat(24),
      }),
    ).toThrow(/live keys/);
    expect(() =>
      loadEnv({ ...base, RAZORPAY_KEY_ID: 'not-a-key', RAZORPAY_KEY_SECRET: 'x'.repeat(24) }),
    ).toThrow(/rzp_test_/);
    const ok = loadEnv({
      ...base,
      RAZORPAY_KEY_ID: 'rzp_test_ABCDEF123456',
      RAZORPAY_KEY_SECRET: 'x'.repeat(24),
    });
    expect(ok.RAZORPAY_KEY_ID).toBe('rzp_test_ABCDEF123456');
    expect(ok.ADS_REWARDED_ENABLED).toBe(false);
    expect(ok.GOOGLE_PLAY_PACKAGE_NAME).toBe('in.nutrix.app');
  });
});

describe('AdMob SSV', () => {
  it('accepts a correctly signed callback and rejects tampering or unknown keys', async () => {
    const { keys, callback } = fakeAdMob();
    const query = callback({ transaction_id: 'tx1', user_id: 'u1', reward_amount: '1' });
    await expect(verifySsv(query, keys)).resolves.toMatchObject({ transactionId: 'tx1' });
    await expect(verifySsv(query.replace('tx1', 'tx2'), keys)).rejects.toThrow();
    await expect(verifySsv(query.replace('key_id=3335741209', 'key_id=1'), keys)).rejects.toThrow();
    await expect(verifySsv('transaction_id=tx1', keys)).rejects.toThrow();
  });
});
