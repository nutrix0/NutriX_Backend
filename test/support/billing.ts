import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import type { AdMobKeySource } from '../../src/modules/billing/ads.js';
import {
  GooglePubSubVerifier,
  PlayApiError,
  type PlayPublisher,
  type PlaySubscriptionPurchase,
  type PlaySubscriptionState,
} from '../../src/modules/billing/play.js';
import {
  RazorpayError,
  type RazorpayApi,
  type RazorpayInvoice,
  type RazorpayPayment,
  type RazorpayPlan,
  type RazorpayRefund,
  type RazorpaySubscription,
} from '../../src/modules/billing/razorpay.js';

export const FAKE_KEY_ID = 'rzp_test_FAKEKEY12345';
export const FAKE_KEY_SECRET = 'fake_key_secret_for_tests';
export const FAKE_WEBHOOK_SECRET = 'fake_webhook_secret_for_tests';

const unix = (d: Date) => Math.floor(d.getTime() / 1000);
const PERIOD_S = { monthly: 30 * 86_400, yearly: 365 * 86_400 } as const;

/** An in-memory Razorpay that behaves like the real API for the calls NutriX makes. */
export class FakeRazorpay implements RazorpayApi {
  readonly keyId = FAKE_KEY_ID;
  readonly plans = new Map<string, RazorpayPlan>();
  readonly subs = new Map<string, RazorpaySubscription>();
  readonly payments = new Map<string, RazorpayPayment>();
  readonly invoices: RazorpayInvoice[] = [];
  readonly refunds: RazorpayRefund[] = [];
  readonly cancels: { id: string; atCycleEnd: boolean }[] = [];
  /** Make the next N calls fail with a 500 (provider outage). */
  failNext = 0;
  now: () => Date = () => new Date();
  private seq = 0;

  private id(prefix: string) {
    this.seq++;
    return `${prefix}_${String(this.seq).padStart(10, '0')}AbC`;
  }

  private maybeFail() {
    if (this.failNext > 0) {
      this.failNext--;
      return Promise.reject(new RazorpayError(500, 'SERVER_ERROR', 'temporary outage'));
    }
    return Promise.resolve();
  }

  private get(id: string) {
    const s = this.subs.get(id);
    if (!s) throw new RazorpayError(400, 'BAD_REQUEST_ERROR', 'The id provided does not exist');
    return s;
  }

  private periodOf(sub: RazorpaySubscription) {
    return this.plans.get(sub.plan_id)?.period === 'yearly' ? PERIOD_S.yearly : PERIOD_S.monthly;
  }

  async createSubscription(input: {
    planId: string;
    totalCount: number;
    expireBy: Date;
    notes: Record<string, string>;
  }) {
    await this.maybeFail();
    if (!this.plans.has(input.planId)) {
      throw new RazorpayError(400, 'BAD_REQUEST_ERROR', 'plan does not exist');
    }
    const sub: RazorpaySubscription = {
      id: this.id('sub'),
      plan_id: input.planId,
      status: 'created',
      current_start: null,
      current_end: null,
      ended_at: null,
      start_at: null,
      charge_at: null,
      paid_count: 0,
      notes: input.notes,
    };
    this.subs.set(sub.id, sub);
    return { ...sub };
  }

  async fetchSubscription(id: string) {
    await this.maybeFail();
    return { ...this.get(id) };
  }

  async cancelSubscription(id: string, atCycleEnd: boolean) {
    await this.maybeFail();
    const sub = this.get(id);
    if (sub.status === 'cancelled' || sub.status === 'completed' || sub.status === 'expired') {
      throw new RazorpayError(400, 'BAD_REQUEST_ERROR', 'Subscription is not cancellable');
    }
    this.cancels.push({ id, atCycleEnd });
    if (atCycleEnd) {
      sub.has_scheduled_changes = true;
      sub.end_at = sub.current_end;
    } else {
      sub.status = 'cancelled';
      sub.ended_at = unix(this.now());
    }
    return { ...sub };
  }

  async fetchPayment(id: string) {
    await this.maybeFail();
    const p = this.payments.get(id);
    if (!p) throw new RazorpayError(400, 'BAD_REQUEST_ERROR', 'no such payment');
    return { ...p };
  }

  async listSubscriptionInvoices(subscriptionId: string) {
    await this.maybeFail();
    return this.invoices.filter((i) => i.subscription_id === subscriptionId);
  }

  async fetchInvoice(id: string) {
    await this.maybeFail();
    const inv = this.invoices.find((i) => i.id === id);
    if (!inv) throw new RazorpayError(400, 'BAD_REQUEST_ERROR', 'no such invoice');
    return inv;
  }

  async refundPayment(paymentId: string, input: { amountPaise?: number }) {
    await this.maybeFail();
    const p = this.payments.get(paymentId);
    if (!p) throw new RazorpayError(400, 'BAD_REQUEST_ERROR', 'no such payment');
    const amount = input.amountPaise ?? p.amount - p.amount_refunded;
    p.amount_refunded += amount;
    p.refund_status = p.amount_refunded >= p.amount ? 'full' : 'partial';
    if (p.amount_refunded >= p.amount) p.status = 'refunded';
    const refund = { id: this.id('rfnd'), payment_id: paymentId, amount, status: 'processed' };
    this.refunds.push(refund);
    return refund;
  }

  async listPlans() {
    await this.maybeFail();
    return [...this.plans.values()];
  }

  async createPlan(input: {
    period: 'monthly' | 'yearly';
    interval: number;
    amountPaise: number;
    name: string;
    notes: Record<string, string>;
  }) {
    await this.maybeFail();
    const plan: RazorpayPlan = {
      id: this.id('plan'),
      period: input.period,
      interval: input.interval,
      item: { amount: input.amountPaise, currency: 'INR', name: input.name },
      notes: input.notes,
    };
    this.plans.set(plan.id, plan);
    return plan;
  }

  // ----- what the customer and Razorpay do -----------------------------------------------

  private addPayment(sub: RazorpaySubscription, status: 'captured' | 'failed', at: Date) {
    const plan = this.plans.get(sub.plan_id);
    const payment: RazorpayPayment = {
      id: this.id('pay'),
      amount: plan?.item.amount ?? 2_900,
      currency: 'INR',
      status,
      method: 'upi',
      amount_refunded: 0,
      refund_status: null,
      created_at: unix(at),
      ...(status === 'failed' ? { error_description: 'Payment declined by the bank' } : {}),
    };
    const invoice: RazorpayInvoice = {
      id: this.id('inv'),
      subscription_id: sub.id,
      payment_id: payment.id,
      status: status === 'captured' ? 'paid' : 'issued',
    };
    payment.invoice_id = invoice.id;
    this.payments.set(payment.id, payment);
    this.invoices.push(invoice);
    return payment;
  }

  /** Checkout completes: first charge captured, subscription active. Returns the payment. */
  pay(subId: string): RazorpayPayment {
    const sub = this.get(subId);
    const now = this.now();
    const payment = this.addPayment(sub, 'captured', now);
    sub.status = 'active';
    sub.paid_count++;
    sub.current_start = unix(now);
    sub.current_end = unix(now) + this.periodOf(sub);
    return payment;
  }

  /** A renewal charge goes through: the next cycle starts. */
  renew(subId: string): RazorpayPayment {
    const sub = this.get(subId);
    const payment = this.addPayment(sub, 'captured', this.now());
    sub.status = 'active';
    sub.paid_count++;
    sub.current_start = sub.current_end ?? unix(this.now());
    sub.current_end = sub.current_start + this.periodOf(sub);
    return payment;
  }

  /** A renewal charge fails: Razorpay retries (pending), then gives up (halted). */
  failRenewal(subId: string, halted = false): RazorpayPayment {
    const sub = this.get(subId);
    const payment = this.addPayment(sub, 'failed', this.now());
    sub.status = halted ? 'halted' : 'pending';
    return payment;
  }

  setStatus(subId: string, status: RazorpaySubscription['status']) {
    this.get(subId).status = status;
  }

  /** The signature Razorpay Checkout gives the success handler. */
  static checkoutSignature(paymentId: string, subscriptionId: string) {
    return createHmac('sha256', FAKE_KEY_SECRET)
      .update(`${paymentId}|${subscriptionId}`)
      .digest('hex');
  }

  /** A signed webhook delivery for `event` about `subId` (and optionally a payment). */
  webhook(event: string, subId: string | null, paymentId?: string, extra: object = {}) {
    const payload: Record<string, unknown> = { ...extra };
    if (subId) payload.subscription = { entity: { ...this.get(subId) } };
    if (paymentId) payload.payment = { entity: { ...this.payments.get(paymentId) } };
    const body = JSON.stringify({ entity: 'event', event, payload, created_at: unix(this.now()) });
    return {
      body,
      signature: createHmac('sha256', FAKE_WEBHOOK_SECRET).update(body).digest('hex'),
    };
  }
}

// ----- Google Play ---------------------------------------------------------------------------

export class FakePlay implements PlayPublisher {
  readonly configured = true;
  readonly packageName = 'in.nutrix.app';
  readonly purchases = new Map<string, PlaySubscriptionPurchase>();
  readonly acknowledged: string[] = [];

  /** A new purchase in `state`, bought for the account with `accountId`. */
  buy(
    token: string,
    opts: {
      accountId?: string;
      state?: PlaySubscriptionState;
      basePlanId?: string;
      expiry?: Date;
      orderId?: string;
      linkedPurchaseToken?: string;
      autoRenew?: boolean;
    } = {},
  ) {
    this.purchases.set(token, {
      subscriptionState: opts.state ?? 'SUBSCRIPTION_STATE_ACTIVE',
      startTime: new Date().toISOString(),
      latestOrderId: opts.orderId ?? `GPA.order-${token.split('-')[2] ?? token.slice(-6)}`,
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      ...(opts.linkedPurchaseToken ? { linkedPurchaseToken: opts.linkedPurchaseToken } : {}),
      ...(opts.accountId
        ? { externalAccountIdentifiers: { obfuscatedExternalAccountId: opts.accountId } }
        : {}),
      testPurchase: {},
      lineItems: [
        {
          productId: 'nutrix_premium',
          expiryTime: (opts.expiry ?? new Date(Date.now() + 30 * 86_400_000)).toISOString(),
          autoRenewingPlan: { autoRenewEnabled: opts.autoRenew ?? true },
          offerDetails: { basePlanId: opts.basePlanId ?? 'monthly' },
        },
      ],
    });
  }

  update(
    token: string,
    change: Partial<PlaySubscriptionPurchase> & { expiry?: Date; autoRenew?: boolean },
  ) {
    const p = this.purchases.get(token);
    if (!p) throw new Error('no such purchase');
    const { expiry, autoRenew, ...rest } = change;
    Object.assign(p, rest);
    const line = p.lineItems?.[0];
    if (line && expiry) line.expiryTime = expiry.toISOString();
    if (line && autoRenew !== undefined) line.autoRenewingPlan = { autoRenewEnabled: autoRenew };
  }

  getSubscription(token: string) {
    const p = this.purchases.get(token);
    if (!p) return Promise.reject(new PlayApiError(404, 'The purchase token was not found.'));
    return Promise.resolve(structuredClone(p));
  }

  acknowledge(_productId: string, token: string) {
    this.acknowledged.push(token);
    const p = this.purchases.get(token);
    if (p) p.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
    return Promise.resolve();
  }
}

export const RTDN_AUDIENCE = 'https://api.nutrix.test/v1/webhooks/play-rtdn';
export const RTDN_EMAIL = 'rtdn-push@nutrix-test.iam.gserviceaccount.com';

/** Pub/Sub push tokens signed by a local key the verifier trusts. */
export async function fakeRtdn() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'p1', alg: 'RS256', use: 'sig' };
  const verifier = new GooglePubSubVerifier(
    RTDN_AUDIENCE,
    RTDN_EMAIL,
    createLocalJWKSet({ keys: [jwk] }),
  );
  const token = (claims: { email?: string; aud?: string } = {}) =>
    new SignJWT({ email: claims.email ?? RTDN_EMAIL, email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'p1' })
      .setIssuer('https://accounts.google.com')
      .setAudience(claims.aud ?? RTDN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  return { verifier, token };
}

let messageSeq = 0;
/** A Pub/Sub push body wrapping an RTDN message. */
export function rtdnBody(message: object) {
  messageSeq++;
  return {
    message: {
      data: Buffer.from(JSON.stringify(message)).toString('base64'),
      messageId: `msg-${messageSeq}-${Date.now()}`,
    },
    subscription: 'projects/nutrix-test/subscriptions/play-rtdn',
  };
}

// ----- AdMob SSV ----------------------------------------------------------------------------

export function fakeAdMob() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keys: AdMobKeySource = {
    key: (id) => Promise.resolve(id === '3335741209' ? pem : undefined),
  };
  /** The query string AdMob sends (signed content first, then signature and key_id). */
  const callback = (params: Record<string, string>) => {
    const content = new URLSearchParams(params).toString();
    const signature = sign('sha256', Buffer.from(content), {
      key: privateKey,
      dsaEncoding: 'der',
    }).toString('base64url');
    return `${content}&signature=${signature}&key_id=3335741209`;
  };
  return { keys, callback };
}
