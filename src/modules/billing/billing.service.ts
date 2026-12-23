import { createHash, createHmac } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import type { Logger } from '../../core/logger.js';
import type { UserModel } from '../users/user.model.js';
import {
  type BillingCustomerDoc,
  type BillingEventDoc,
  type BillingProvider,
  type GrantDoc,
  type PaymentDoc,
  type PaymentStatus,
  type SubscriptionDoc,
  type SubscriptionStatus,
} from './billing.models.js';
import {
  PLAN_IDS,
  PLANS,
  planForPlay,
  premiumBenefits,
  RAZORPAY_GRACE_DAYS,
  type PlanId,
} from './billing.plans.js';
import type { Entitlement, EntitlementService } from './entitlement.service.js';
import {
  PLAY_NOTIFICATION_TYPES,
  PlayApiError,
  type PlayPublisher,
  type PlaySubscriptionPurchase,
  type RtdnMessage,
  type RtdnVerifier,
} from './play.js';
import {
  notesOf,
  RazorpayError,
  verifySubscriptionPaymentSignature,
  verifyWebhookSignature,
  type RazorpayApi,
  type RazorpayPayment,
  type RazorpaySubscription,
} from './razorpay.js';
import { renderReceiptPdf } from './receipt-pdf.js';

export const BILLING_RECONCILE_JOB = 'billing.reconcile';
export const BILLING_RECONCILE_SCHEDULER_ID = 'billing-reconcile';

const DAY_MS = 86_400_000;
const PERIOD_MS: Record<'monthly' | 'yearly', number> = {
  monthly: 30 * DAY_MS,
  yearly: 365 * DAY_MS,
};
/** An unpaid Razorpay subscription is reused for this long instead of creating another. */
const REUSE_PENDING_MS = 23 * 3_600_000;
/** How long a Razorpay checkout link stays payable. */
const CHECKOUT_EXPIRY_MS = 24 * 3_600_000;
/** A webhook delivery still "processing" after this is considered crashed and redone. */
const EVENT_STALE_MS = 5 * 60_000;

export interface RazorpaySettings {
  api: RazorpayApi;
  keySecret: string;
  webhookSecret: string | undefined;
  mode: 'test' | 'live';
}

/**
 * Where the Razorpay plan ids live (the system_config collection). Accessed without a Mongoose
 * model, so importing billing never auto-creates that collection ahead of its migration.
 */
export interface BillingConfigStore {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, description: string): Promise<void>;
}

export const systemConfigStore = (
  collection: () => {
    findOne(filter: object): Promise<{ value?: unknown } | null>;
    updateOne(filter: object, update: object, options: object): Promise<unknown>;
  },
): BillingConfigStore => ({
  async get<T>(key: string) {
    const doc = await collection().findOne({ key });
    return (doc?.value ?? null) as T | null;
  },
  async set(key, value, description) {
    await collection().updateOne(
      { key },
      {
        $set: { value, description, updatedBy: 'billing:razorpay:plans', updatedAt: new Date() },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );
  },
});

export interface BillingServiceDeps {
  subscriptions: Model<SubscriptionDoc>;
  payments: Model<PaymentDoc>;
  events: Model<BillingEventDoc>;
  grants: Model<GrantDoc>;
  customers: Model<BillingCustomerDoc>;
  counters: Model<{ _id: string; seq: number }>;
  users: UserModel;
  config: BillingConfigStore;
  entitlements: EntitlementService;
  /** Null when RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set. */
  razorpay: RazorpaySettings | null;
  play: PlayPublisher;
  rtdn: RtdnVerifier;
  /** Key for the opaque account id given to Google Play. */
  playAccountKey: Buffer;
  /** Pepper for the hash that replaces user ids on erased accounts' payment records. */
  subjectPepper: Buffer;
  aiEnabled: () => boolean;
  /** Admin setting (billing.display): the plan pricing screens highlight. */
  highlightPlanId?: () => PlanId | null;
  logger: Logger;
  now?: () => Date;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const fromUnix = (s: number | null | undefined) => (s ? new Date(s * 1000) : null);
const oid = (id: string) => new Types.ObjectId(id);

type SubscriptionPatch = Pick<
  SubscriptionDoc,
  | 'status'
  | 'providerStatus'
  | 'currentPeriodStart'
  | 'currentPeriodEnd'
  | 'cancelAtPeriodEnd'
  | 'autoRenewing'
  | 'graceUntil'
  | 'startedAt'
  | 'endedAt'
>;

/**
 * Razorpay status → ours. Always computed from a fresh fetch, so the order in which webhooks
 * arrive never matters.
 */
export function mapRazorpaySubscription(
  sub: RazorpaySubscription,
  prior: Pick<SubscriptionDoc, 'cancelAtPeriodEnd' | 'graceUntil' | 'startedAt' | 'planId'> | null,
  hasCapturedPayment: boolean,
  lastPaidAt: Date | null,
  now: Date,
): SubscriptionPatch {
  const planId = prior?.planId ?? 'premium_monthly';
  const start = fromUnix(sub.current_start);
  let end = fromUnix(sub.current_end);
  // Paid but Razorpay hasn't filled in the cycle yet (the first seconds after checkout).
  if (!end && lastPaidAt) end = new Date(lastPaidAt.getTime() + PERIOD_MS[PLANS[planId].period]);
  const graceFrom = end && end > now ? end : now;
  const grace = prior?.graceUntil ?? new Date(graceFrom.getTime() + RAZORPAY_GRACE_DAYS * DAY_MS);
  const cancelling =
    Boolean(prior?.cancelAtPeriodEnd) || Boolean(sub.end_at && sub.has_scheduled_changes);
  const base = {
    providerStatus: sub.status,
    currentPeriodStart: start,
    currentPeriodEnd: end,
    startedAt: prior?.startedAt ?? (sub.status === 'created' ? null : (start ?? lastPaidAt)),
    endedAt: fromUnix(sub.ended_at),
    cancelAtPeriodEnd: false,
    autoRenewing: false,
    graceUntil: null as Date | null,
  };
  const status = ((): SubscriptionStatus => {
    switch (sub.status) {
      case 'created':
        return 'pending';
      case 'authenticated':
        // Immediate first charge: active as soon as that payment is captured.
        return hasCapturedPayment || sub.paid_count > 0 ? 'active' : 'pending';
      case 'active':
        return 'active';
      case 'pending':
        return 'grace';
      case 'halted':
        return now < grace ? 'grace' : 'on_hold';
      case 'paused':
        return 'paused';
      case 'cancelled':
        return 'cancelled';
      case 'completed':
      case 'expired':
        return 'expired';
    }
  })();
  if (status === 'active') {
    return { ...base, status, cancelAtPeriodEnd: cancelling, autoRenewing: !cancelling };
  }
  if (status === 'grace') return { ...base, status, graceUntil: grace, autoRenewing: true };
  if (status === 'on_hold') return { ...base, status, graceUntil: grace };
  if (status === 'cancelled') return { ...base, status, cancelAtPeriodEnd: true };
  return { ...base, status };
}

/** Google Play state → ours. */
export function mapPlayPurchase(p: PlaySubscriptionPurchase): SubscriptionPatch & {
  planId: PlanId | null;
  productId: string | null;
} {
  const line = p.lineItems?.[0];
  const expiry = line?.expiryTime ? new Date(line.expiryTime) : null;
  const autoRenew = line?.autoRenewingPlan?.autoRenewEnabled ?? false;
  const status = ((): SubscriptionStatus => {
    switch (p.subscriptionState) {
      case 'SUBSCRIPTION_STATE_ACTIVE':
        return 'active';
      case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD':
        return 'grace';
      case 'SUBSCRIPTION_STATE_ON_HOLD':
        return 'on_hold';
      case 'SUBSCRIPTION_STATE_PAUSED':
        return 'paused';
      case 'SUBSCRIPTION_STATE_CANCELED':
        return 'cancelled';
      case 'SUBSCRIPTION_STATE_EXPIRED':
      case 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED':
        return 'expired';
      case 'SUBSCRIPTION_STATE_PENDING':
      case 'SUBSCRIPTION_STATE_UNSPECIFIED':
        return 'pending';
    }
  })();
  return {
    planId: line ? planForPlay(line.productId, line.offerDetails?.basePlanId) : null,
    productId: line?.productId ?? null,
    status,
    providerStatus: p.subscriptionState,
    currentPeriodStart: null,
    currentPeriodEnd: expiry,
    // In the grace period Play extends expiryTime to the end of grace.
    graceUntil: status === 'grace' ? expiry : null,
    cancelAtPeriodEnd: status === 'cancelled' || (status === 'active' && !autoRenew),
    autoRenewing: autoRenew && (status === 'active' || status === 'grace'),
    startedAt: p.startTime ? new Date(p.startTime) : null,
    endedAt: status === 'expired' ? expiry : null,
  };
}

const paymentStatusOf = (p: RazorpayPayment): PaymentStatus | null => {
  if (p.status === 'failed') return 'failed';
  if (p.status === 'refunded' || (p.amount_refunded >= p.amount && p.amount > 0)) return 'refunded';
  if (p.status === 'captured') return p.amount_refunded > 0 ? 'partially_refunded' : 'captured';
  return null; // created / authorized: not money yet
};

export interface PaymentView {
  id: string;
  provider: BillingProvider;
  planId: PlanId;
  amountPaise: number;
  refundedPaise: number;
  currency: string;
  status: PaymentStatus;
  method: string | null;
  failureReason: string | null;
  paidAt: string;
  receiptNumber: string | null;
  /** Razorpay payments have a NutriX receipt; Google Play sends its own. */
  receiptAvailable: boolean;
}

const paymentView = (p: PaymentDoc): PaymentView => ({
  id: p._id.toHexString(),
  provider: p.provider,
  planId: p.planId,
  amountPaise: p.amountPaise,
  refundedPaise: p.refundedPaise,
  currency: p.currency,
  status: p.status,
  method: p.method,
  failureReason: p.failureReason,
  paidAt: p.paidAt.toISOString(),
  receiptNumber: p.receiptNumber,
  receiptAvailable: p.provider === 'razorpay' && p.status !== 'failed' && Boolean(p.receiptNumber),
});

export type BillingEntitlement = Entitlement & {
  /** Pass as obfuscatedAccountId to Google Play's purchase flow. */
  playAccountId: string;
  /** Razorpay subscription waiting for its first payment (finish checkout or try again). */
  pendingCheckout: { subscriptionId: string; planId: PlanId } | null;
};

export class BillingService {
  constructor(private readonly deps: BillingServiceDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  get razorpayConfigured(): boolean {
    return this.deps.razorpay !== null;
  }

  get playConfigured(): boolean {
    return this.deps.play.configured;
  }

  private razorpay(): RazorpaySettings {
    if (!this.deps.razorpay) {
      throw errors.unavailable('Payments on the web are not configured on this server.');
    }
    return this.deps.razorpay;
  }

  private providerError(err: unknown, what: string): never {
    if (err instanceof AppError) throw err;
    this.deps.logger.error(
      { err: err instanceof RazorpayError || err instanceof PlayApiError ? err.message : err },
      `billing provider call failed: ${what}`,
    );
    throw new AppError(502, ErrorCode.PAYMENT_PROVIDER_ERROR, {
      detail: 'The payment provider could not be reached. Nothing was charged; try again shortly.',
    });
  }

  // ----- plans and entitlement -------------------------------------------------------------

  plans() {
    const monthly = PLANS.premium_monthly.amountPaise;
    return {
      currency: 'INR' as const,
      plans: PLAN_IDS.map((id) => {
        const p = PLANS[id];
        const months = p.period === 'yearly' ? 12 : 1;
        return {
          id,
          period: p.period,
          amountPaise: p.amountPaise,
          currency: p.currency,
          perMonthPaise: Math.round(p.amountPaise / months),
          savingsPercent:
            months === 12 ? Math.round((1 - p.amountPaise / (monthly * 12)) * 100) : 0,
          name: p.name,
          providers: {
            razorpay: { available: this.razorpayConfigured },
            play: {
              available: this.playConfigured,
              productId: p.play.productId,
              basePlanId: p.play.basePlanId,
            },
          },
        };
      }),
      highlightPlanId: this.deps.highlightPlanId?.() ?? 'premium_yearly',
      benefits: premiumBenefits(this.deps.aiEnabled()),
      taxNote: {
        en: 'Prices include GST.',
        hi: 'कीमतों में GST शामिल है।',
      },
    };
  }

  /** The opaque, stable id NutriX gives Google Play for this account (created on first use). */
  async playAccountId(userId: string): Promise<string> {
    const value = createHmac('sha256', this.deps.playAccountKey).update(userId).digest('hex');
    await this.deps.customers.updateOne(
      { userId: oid(userId) },
      { $setOnInsert: { userId: oid(userId), playAccountId: value, createdAt: this.now() } },
      { upsert: true },
    );
    return value;
  }

  async entitlement(userId: string): Promise<BillingEntitlement> {
    // Without webhooks (a developer machine) a fresh checkout is confirmed by polling here.
    const pending = await this.deps.subscriptions
      .findOne({ userId: oid(userId), provider: 'razorpay', status: 'pending' })
      .sort({ createdAt: -1 })
      .lean<SubscriptionDoc>();
    const now = this.now();
    if (
      pending &&
      this.deps.razorpay &&
      now.getTime() - pending.createdAt.getTime() < REUSE_PENDING_MS &&
      now.getTime() - pending.lastSyncedAt.getTime() > 15_000
    ) {
      await this.syncRazorpay(pending.externalId).catch((err: unknown) => {
        this.deps.logger.warn({ err: (err as Error).message }, 'pending subscription check failed');
      });
    }
    const [entitlement, playAccountId, stillPending] = await Promise.all([
      this.deps.entitlements.entitlementFor(userId),
      this.playAccountId(userId),
      pending
        ? this.deps.subscriptions
            .findOne({ _id: pending._id, status: 'pending' }, { externalId: 1, planId: 1 })
            .lean<Pick<SubscriptionDoc, 'externalId' | 'planId'>>()
        : null,
    ]);
    return {
      ...entitlement,
      playAccountId,
      pendingCheckout:
        stillPending && entitlement.tier === 'free'
          ? { subscriptionId: stillPending.externalId, planId: stillPending.planId }
          : null,
    };
  }

  // ----- Razorpay: checkout ---------------------------------------------------------------

  private async razorpayPlanIds(): Promise<Partial<Record<PlanId, string>>> {
    const key = `billing.razorpay.plans.${this.razorpay().mode}`;
    return (await this.deps.config.get<Partial<Record<PlanId, string>>>(key)) ?? {};
  }

  private async assertNotPremium(userId: string) {
    const current = await this.deps.entitlements.compute(userId);
    if (current.tier === 'premium' && current.source !== 'grant') {
      throw new AppError(409, ErrorCode.ALREADY_SUBSCRIBED, {
        detail:
          current.source === 'play'
            ? 'You already have Premium through Google Play.'
            : 'You already have Premium.',
      });
    }
  }

  async createRazorpaySubscription(userId: string, planId: PlanId) {
    const rp = this.razorpay();
    await this.assertNotPremium(userId);
    const user = await this.deps.users.findById(userId, { email: 1 }).lean();
    if (!user) throw errors.notFound();
    const checkout = (subscriptionId: string) => ({
      subscriptionId,
      keyId: rp.api.keyId,
      name: 'NutriX',
      description: PLANS[planId].name.en,
      prefill: { email: user.email },
      notes: { nutrix_plan_id: planId },
    });

    // Reuse a recent unpaid one for the same plan rather than leaving orphans behind.
    const now = this.now();
    const reusable = await this.deps.subscriptions
      .findOne({
        userId: oid(userId),
        provider: 'razorpay',
        planId,
        status: 'pending',
        createdAt: { $gt: new Date(now.getTime() - REUSE_PENDING_MS) },
      })
      .lean<SubscriptionDoc>();
    if (reusable) return checkout(reusable.externalId);

    const razorpayPlanId = (await this.razorpayPlanIds())[planId];
    if (!razorpayPlanId) {
      throw errors.unavailable(
        'Subscription plans are not set up yet (run npm run billing:razorpay:plans).',
      );
    }
    let sub: RazorpaySubscription;
    try {
      sub = await rp.api.createSubscription({
        planId: razorpayPlanId,
        totalCount: PLANS[planId].razorpay.totalCount,
        expireBy: new Date(now.getTime() + CHECKOUT_EXPIRY_MS),
        notes: { nutrix_user_id: userId, nutrix_plan_id: planId },
      });
    } catch (err) {
      this.providerError(err, 'create subscription');
    }
    await this.deps.subscriptions.create({
      userId: oid(userId),
      provider: 'razorpay',
      externalId: sub.id,
      planId,
      status: 'pending',
      providerStatus: sub.status,
      lastSyncedAt: now,
    });
    this.deps.logger.info(
      { userId, planId, subscriptionId: sub.id },
      'razorpay subscription created',
    );
    return checkout(sub.id);
  }

  /** Called by the website after checkout succeeds; the signature proves it came from Razorpay. */
  async verifyRazorpayCheckout(
    userId: string,
    body: {
      razorpay_payment_id: string;
      razorpay_subscription_id: string;
      razorpay_signature: string;
    },
  ): Promise<BillingEntitlement> {
    const rp = this.razorpay();
    const valid = verifySubscriptionPaymentSignature({
      paymentId: body.razorpay_payment_id,
      subscriptionId: body.razorpay_subscription_id,
      signature: body.razorpay_signature,
      keySecret: rp.keySecret,
    });
    if (!valid) {
      throw new AppError(400, ErrorCode.INVALID_SIGNATURE, {
        detail: 'This payment confirmation could not be verified.',
      });
    }
    const sub = await this.deps.subscriptions
      .findOne({ provider: 'razorpay', externalId: body.razorpay_subscription_id })
      .lean<SubscriptionDoc>();
    if (!sub || sub.userId?.toHexString() !== userId)
      throw errors.notFound('Subscription not found.');
    try {
      await this.syncRazorpay(sub.externalId, body.razorpay_payment_id);
    } catch (err) {
      this.providerError(err, 'verify checkout');
    }
    return this.entitlement(userId);
  }

  async cancelRazorpay(userId: string, atPeriodEnd: boolean): Promise<BillingEntitlement> {
    const rp = this.razorpay();
    const sub = await this.deps.subscriptions
      .findOne({
        userId: oid(userId),
        provider: 'razorpay',
        status: { $in: ['active', 'grace', 'on_hold', 'paused'] },
      })
      .sort({ updatedAt: -1 })
      .lean<SubscriptionDoc>();
    if (!sub) throw errors.notFound('No web subscription to cancel.');
    try {
      await rp.api.cancelSubscription(sub.externalId, atPeriodEnd && sub.status === 'active');
    } catch (err) {
      this.providerError(err, 'cancel subscription');
    }
    if (atPeriodEnd) {
      await this.deps.subscriptions.updateOne(
        { _id: sub._id },
        { $set: { cancelAtPeriodEnd: true } },
      );
    }
    await this.syncRazorpay(sub.externalId).catch((err: unknown) => {
      this.deps.logger.warn({ err: (err as Error).message }, 'sync after cancel failed');
    });
    this.deps.logger.info({ userId, atPeriodEnd }, 'razorpay subscription cancelled');
    return this.entitlement(userId);
  }

  // ----- Razorpay: state sync ---------------------------------------------------------------

  /** Allocates the next receipt number for the year (NX-2027-000001). */
  private async nextReceiptNumber(at: Date): Promise<string> {
    const year = at.getUTCFullYear();
    const counter = await this.deps.counters
      .findOneAndUpdate(
        { _id: `receipt-${year}` },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' },
      )
      .lean();
    return `NX-${year}-${String(counter.seq).padStart(6, '0')}`;
  }

  /** Inserts or updates our copy of a Razorpay payment. Returns true for a captured one. */
  private async recordRazorpayPayment(sub: SubscriptionDoc, p: RazorpayPayment): Promise<boolean> {
    const status = paymentStatusOf(p);
    if (!status) return false;
    const existing = await this.deps.payments
      .findOne({ provider: 'razorpay', externalId: p.id })
      .lean<PaymentDoc>();
    const paidAt = fromUnix(p.created_at) ?? this.now();
    const set = {
      status,
      refundedPaise: p.amount_refunded,
      method: p.method,
      failureReason: status === 'failed' ? (p.error_description ?? null) : null,
    };
    if (existing) {
      await this.deps.payments.updateOne({ _id: existing._id }, { $set: set });
    } else {
      try {
        await this.deps.payments.create({
          userId: sub.userId,
          provider: 'razorpay',
          externalId: p.id,
          subscriptionId: sub._id,
          planId: sub.planId,
          amountPaise: p.amount,
          currency: p.currency,
          paidAt,
          receiptNumber: status === 'failed' ? null : await this.nextReceiptNumber(paidAt),
          ...set,
        });
      } catch (err) {
        // A concurrent webhook recorded it first.
        if ((err as { code?: number }).code !== 11000) throw err;
        await this.deps.payments.updateOne(
          { provider: 'razorpay', externalId: p.id },
          { $set: set },
        );
      }
    }
    return status !== 'failed';
  }

  /**
   * Fetches the subscription and its invoices from Razorpay and brings our records up to date.
   * Idempotent: running it twice, or out of order with webhooks, gives the same result.
   */
  async syncRazorpay(subscriptionId: string, paymentId?: string): Promise<SubscriptionDoc | null> {
    const rp = this.razorpay();
    const sub = await this.deps.subscriptions
      .findOne({ provider: 'razorpay', externalId: subscriptionId })
      .lean<SubscriptionDoc>();
    if (!sub) return null;
    const remote = await rp.api.fetchSubscription(subscriptionId);

    // Payments: the one we were told about, plus every invoice's (covers missed webhooks).
    const paymentIds = new Set<string>(paymentId ? [paymentId] : []);
    if (remote.status !== 'created') {
      for (const inv of await rp.api.listSubscriptionInvoices(subscriptionId)) {
        if (inv.payment_id) paymentIds.add(inv.payment_id);
      }
    }
    let lastPaidAt: Date | null = null;
    let captured = false;
    for (const id of paymentIds) {
      const p = await rp.api.fetchPayment(id);
      if (await this.recordRazorpayPayment(sub, p)) {
        captured = true;
        const at = fromUnix(p.created_at);
        if (at && (!lastPaidAt || at > lastPaidAt)) lastPaidAt = at;
      }
    }
    if (!captured) {
      const anyCaptured = await this.deps.payments
        .findOne({ subscriptionId: sub._id, status: { $ne: 'failed' } }, { paidAt: 1 })
        .sort({ paidAt: -1 })
        .lean<Pick<PaymentDoc, 'paidAt'>>();
      if (anyCaptured) {
        captured = true;
        lastPaidAt = anyCaptured.paidAt;
      }
    }

    const now = this.now();
    const patch = mapRazorpaySubscription(remote, sub, captured, lastPaidAt, now);
    const updated = await this.deps.subscriptions
      .findOneAndUpdate(
        { _id: sub._id },
        { $set: { ...patch, lastSyncedAt: now } },
        { returnDocument: 'after' },
      )
      .lean<SubscriptionDoc>();
    await this.deps.entitlements.invalidate(sub.userId?.toHexString());
    return updated;
  }

  // ----- Razorpay: webhooks -----------------------------------------------------------------

  /**
   * Records the delivery (de-duplicated by event id) and runs `work` once. A delivery that failed
   * before, or crashed mid-way, runs again; one that succeeded is acknowledged without work.
   */
  private async onceForEvent(
    provider: BillingProvider,
    eventId: string,
    type: string,
    externalId: string | null,
    work: () => Promise<'processed' | 'ignored'>,
  ): Promise<'processed' | 'ignored' | 'duplicate'> {
    const now = this.now();
    try {
      await this.deps.events.create({
        provider,
        eventId,
        type,
        externalId,
        state: 'processing',
        receivedAt: now,
      });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      const claimed = await this.deps.events.findOneAndUpdate(
        {
          provider,
          eventId,
          $or: [
            { state: 'failed' },
            { state: 'processing', receivedAt: { $lt: new Date(now.getTime() - EVENT_STALE_MS) } },
          ],
        },
        { $set: { state: 'processing', receivedAt: now, error: null }, $inc: { attempts: 1 } },
      );
      if (!claimed) return 'duplicate';
    }
    try {
      const outcome = await work();
      await this.deps.events.updateOne(
        { provider, eventId },
        { $set: { state: outcome, processedAt: this.now() } },
      );
      return outcome;
    } catch (err) {
      await this.deps.events.updateOne(
        { provider, eventId },
        { $set: { state: 'failed', error: (err as Error).message.slice(0, 500) } },
      );
      throw err;
    }
  }

  async handleRazorpayWebhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    eventIdHeader: string | undefined,
  ): Promise<'processed' | 'ignored' | 'duplicate'> {
    const rp = this.razorpay();
    if (!rp.webhookSecret) throw errors.unavailable('Razorpay webhooks are not configured.');
    if (!rawBody || !signature || !verifyWebhookSignature(rawBody, signature, rp.webhookSecret)) {
      throw new AppError(400, ErrorCode.INVALID_SIGNATURE, { detail: 'Bad webhook signature.' });
    }
    let body: {
      event?: string;
      payload?: {
        subscription?: { entity?: { id?: string } };
        payment?: { entity?: { id?: string; invoice_id?: string | null } };
        refund?: { entity?: { payment_id?: string } };
      };
    };
    try {
      body = JSON.parse(rawBody.toString('utf8')) as typeof body;
    } catch {
      throw errors.validation([{ path: 'body', message: 'not JSON' }]);
    }
    const type = body.event ?? 'unknown';
    const eventId = eventIdHeader?.slice(0, 128) || sha256(rawBody.toString('utf8'));
    const payload = body.payload ?? {};
    const paymentId = payload.payment?.entity?.id ?? payload.refund?.entity?.payment_id;
    let subscriptionId = payload.subscription?.entity?.id ?? null;

    return this.onceForEvent('razorpay', eventId, type, subscriptionId, async () => {
      if (!subscriptionId && paymentId) {
        // payment.failed / refund.processed: find the subscription through our payment record
        // or the payment's invoice.
        const known = await this.deps.payments
          .findOne({ provider: 'razorpay', externalId: paymentId }, { subscriptionId: 1 })
          .lean<Pick<PaymentDoc, 'subscriptionId'>>();
        if (known?.subscriptionId) {
          const s = await this.deps.subscriptions
            .findById(known.subscriptionId, { externalId: 1 })
            .lean<Pick<SubscriptionDoc, 'externalId'>>();
          subscriptionId = s?.externalId ?? null;
        }
        const invoiceId = payload.payment?.entity?.invoice_id;
        if (!subscriptionId && invoiceId) {
          subscriptionId = (await rp.api.fetchInvoice(invoiceId)).subscription_id;
        }
      }
      if (!subscriptionId) return 'ignored';
      const synced = await this.syncRazorpay(subscriptionId, paymentId);
      return synced ? 'processed' : 'ignored';
    });
  }

  // ----- Google Play ------------------------------------------------------------------------

  private requirePlay() {
    if (!this.deps.play.configured) {
      throw errors.unavailable('Google Play billing is not configured on this server.');
    }
  }

  /**
   * Fetches a Play purchase and stores it for `userId` (or the account it was bought for).
   * Acknowledges new purchases (Play refunds unacknowledged ones after 3 days).
   */
  private async syncPlay(
    purchaseToken: string,
    owner: { userId: string } | null,
  ): Promise<SubscriptionDoc | null> {
    const remote = await this.deps.play.getSubscription(purchaseToken);
    const mapped = mapPlayPurchase(remote);
    const externalId = sha256(purchaseToken);
    const existing = await this.deps.subscriptions
      .findOne({ provider: 'play', externalId })
      .lean<SubscriptionDoc>();

    // Whose purchase is this? The account id we gave Play is authoritative.
    const accountId = remote.externalAccountIdentifiers?.obfuscatedExternalAccountId;
    let userId = existing?.userId?.toHexString() ?? null;
    if (!userId && accountId) {
      const customer = await this.deps.customers
        .findOne({ playAccountId: accountId }, { userId: 1 })
        .lean<Pick<BillingCustomerDoc, 'userId'>>();
      userId = customer?.userId.toHexString() ?? null;
    }
    if (owner) {
      if (userId && userId !== owner.userId) {
        throw new AppError(409, ErrorCode.PURCHASE_IN_USE, {
          detail: 'This Google Play subscription belongs to another NutriX account.',
        });
      }
      if (accountId && accountId !== (await this.playAccountId(owner.userId))) {
        throw new AppError(409, ErrorCode.PURCHASE_IN_USE, {
          detail: 'This Google Play subscription was bought for another NutriX account.',
        });
      }
      userId = owner.userId;
    }
    if (!userId) return null; // RTDN before the app reported it; the app's call will store it.
    if (!mapped.planId) {
      this.deps.logger.warn(
        { productId: mapped.productId },
        'play purchase for an unknown product',
      );
      return null;
    }

    const now = this.now();
    const { planId, productId, ...patch } = mapped;
    // Once replaced by an upgrade, a purchase stays replaced (it would otherwise read "expired").
    if (existing?.status === 'replaced') patch.status = 'replaced';
    const linked = remote.linkedPurchaseToken ? sha256(remote.linkedPurchaseToken) : null;
    const doc = await this.deps.subscriptions
      .findOneAndUpdate(
        { provider: 'play', externalId },
        {
          $set: {
            ...patch,
            planId,
            purchaseToken,
            linkedExternalId: linked,
            testPurchase: Boolean(remote.testPurchase),
            lastSyncedAt: now,
            acknowledged: remote.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
          },
          $setOnInsert: { userId: oid(userId), provider: 'play', externalId },
        },
        { upsert: true, returnDocument: 'after' },
      )
      .lean<SubscriptionDoc>();

    // An upgrade or resubscription replaces the old purchase.
    if (linked) {
      await this.deps.subscriptions.updateOne(
        { provider: 'play', externalId: linked, status: { $ne: 'replaced' } },
        {
          $set: {
            status: 'replaced',
            replacedBy: externalId,
            autoRenewing: false,
            lastSyncedAt: now,
          },
        },
      );
    }

    const entitled = patch.status === 'active' || patch.status === 'grace';
    if (entitled && remote.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING' && productId) {
      await this.deps.play.acknowledge(productId, purchaseToken);
      await this.deps.subscriptions.updateOne(
        { provider: 'play', externalId },
        { $set: { acknowledged: true } },
      );
    }

    // Each order (first purchase, every renewal) is a payment. Play reports no amounts here, so
    // the list price is recorded; Google's own receipt has the exact figure.
    const orderId = remote.lineItems?.[0]?.latestSuccessfulOrderId ?? remote.latestOrderId;
    if (orderId && (entitled || patch.status === 'cancelled')) {
      await this.deps.payments.updateOne(
        { provider: 'play', externalId: orderId },
        {
          $setOnInsert: {
            userId: oid(userId),
            provider: 'play',
            externalId: orderId,
            subscriptionId: doc._id,
            planId,
            amountPaise: PLANS[planId].amountPaise,
            refundedPaise: 0,
            currency: 'INR',
            status: 'captured',
            method: 'google_play',
            failureReason: null,
            paidAt: now,
            receiptNumber: null,
          },
        },
        { upsert: true },
      );
    }
    await this.deps.entitlements.invalidate(userId);
    return doc;
  }

  async registerPlayPurchase(
    userId: string,
    input: { productId: string; purchaseToken: string },
  ): Promise<BillingEntitlement> {
    this.requirePlay();
    try {
      const doc = await this.syncPlay(input.purchaseToken, { userId });
      if (!doc) throw errors.validation([{ path: 'body.productId', message: 'unknown product' }]);
    } catch (err) {
      if (
        err instanceof PlayApiError &&
        (err.status === 400 || err.status === 404 || err.status === 410)
      ) {
        throw errors.validation([
          { path: 'body.purchaseToken', message: 'Google Play does not recognise this purchase' },
        ]);
      }
      this.providerError(err, 'register play purchase');
    }
    return this.entitlement(userId);
  }

  /** Pub/Sub push from Google Play (RTDN). Always re-fetches the purchase. */
  async handlePlayNotification(
    authorization: string | undefined,
    body: { message?: { data?: string; messageId?: string; message_id?: string } },
  ): Promise<'processed' | 'ignored' | 'duplicate'> {
    if (!this.deps.play.configured || !this.deps.rtdn.configured) {
      throw errors.unavailable('Google Play notifications are not configured.');
    }
    try {
      await this.deps.rtdn.verify(authorization);
    } catch {
      throw new AppError(401, ErrorCode.UNAUTHORIZED, { detail: 'Bad push token.' });
    }
    const data = body.message?.data;
    const messageId = body.message?.messageId ?? body.message?.message_id;
    if (!data || !messageId)
      throw errors.validation([{ path: 'body.message', message: 'missing' }]);
    let message: RtdnMessage;
    try {
      message = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as RtdnMessage;
    } catch {
      throw errors.validation([{ path: 'body.message.data', message: 'not base64 JSON' }]);
    }
    if (message.packageName !== this.deps.play.packageName) return 'ignored';

    const sn = message.subscriptionNotification;
    const voided = message.voidedPurchaseNotification;
    const token = sn?.purchaseToken ?? voided?.purchaseToken;
    const type = sn
      ? (PLAY_NOTIFICATION_TYPES[sn.notificationType] ?? `SUBSCRIPTION_${sn.notificationType}`)
      : voided
        ? 'VOIDED_PURCHASE'
        : 'TEST_NOTIFICATION';
    return this.onceForEvent(
      'play',
      messageId.slice(0, 128),
      type,
      token ? sha256(token) : null,
      async () => {
        if (!token) return 'ignored';
        if (voided?.orderId) {
          const order = await this.deps.payments
            .findOne({ provider: 'play', externalId: voided.orderId }, { amountPaise: 1 })
            .lean<Pick<PaymentDoc, '_id' | 'amountPaise'>>();
          if (order) {
            await this.deps.payments.updateOne(
              { _id: order._id },
              { $set: { status: 'refunded', refundedPaise: order.amountPaise } },
            );
          }
        }
        const doc = await this.syncPlay(token, null);
        return doc ? 'processed' : 'ignored';
      },
    );
  }

  // ----- Reconciliation, refunds, grants ------------------------------------------------------

  /**
   * Re-syncs subscriptions that may have changed without us hearing (missed webhooks, dev
   * machines): anything not final, and final ones synced more than a day ago that are within
   * their period. Daily, and every few hours for the non-final ones.
   */
  async reconcile(limit = 200): Promise<{ checked: number; failed: number }> {
    const now = this.now();
    const dayAgo = new Date(now.getTime() - DAY_MS);
    const subs = await this.deps.subscriptions
      .find(
        {
          userId: { $ne: null },
          $or: [
            {
              status: { $in: ['pending', 'active', 'grace', 'on_hold', 'paused'] },
              lastSyncedAt: { $lt: new Date(now.getTime() - 60_000) },
            },
            {
              status: 'cancelled',
              currentPeriodEnd: { $gt: dayAgo },
              lastSyncedAt: { $lt: dayAgo },
            },
          ],
        },
        { provider: 1, externalId: 1, purchaseToken: 1, status: 1, createdAt: 1 },
      )
      .sort({ lastSyncedAt: 1 })
      .limit(limit)
      .lean<SubscriptionDoc[]>();
    let failed = 0;
    for (const s of subs) {
      try {
        if (s.provider === 'razorpay' && this.deps.razorpay) {
          // Checkouts nobody finished: stop polling them after their link expired.
          if (
            s.status === 'pending' &&
            now.getTime() - s.createdAt.getTime() > 2 * CHECKOUT_EXPIRY_MS
          ) {
            await this.deps.subscriptions.updateOne(
              { _id: s._id },
              { $set: { status: 'expired', providerStatus: 'abandoned', lastSyncedAt: now } },
            );
            continue;
          }
          await this.syncRazorpay(s.externalId);
        } else if (s.provider === 'play' && this.deps.play.configured && s.purchaseToken) {
          await this.syncPlay(s.purchaseToken, null);
        }
      } catch (err) {
        failed++;
        this.deps.logger.warn(
          { err: (err as Error).message, provider: s.provider },
          'subscription reconcile failed',
        );
      }
    }
    return { checked: subs.length, failed };
  }

  /** Admin: re-fetch one subscription from its store now (manual reconcile). */
  async resync(subscriptionId: string): Promise<SubscriptionDoc | null> {
    if (!Types.ObjectId.isValid(subscriptionId)) throw errors.notFound();
    const s = await this.deps.subscriptions.findById(subscriptionId).lean<SubscriptionDoc>();
    if (!s) throw errors.notFound();
    try {
      if (s.provider === 'razorpay') {
        this.razorpay();
        await this.syncRazorpay(s.externalId);
      } else {
        if (!this.deps.play.configured || !s.purchaseToken) {
          throw errors.unavailable('Google Play is not configured on this server.');
        }
        await this.syncPlay(s.purchaseToken, null);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.providerError(err, 'resync');
    }
    return this.deps.subscriptions.findById(subscriptionId).lean<SubscriptionDoc>();
  }

  /** Admin: refund a web payment in full or in part (Razorpay). Play refunds are in Play Console. */
  async refund(
    paymentId: string,
    input: { amountPaise?: number; reason: string; actor: string },
  ): Promise<PaymentView> {
    const rp = this.razorpay();
    if (!Types.ObjectId.isValid(paymentId)) throw errors.notFound();
    const payment = await this.deps.payments.findById(paymentId).lean<PaymentDoc>();
    if (!payment || payment.provider !== 'razorpay') throw errors.notFound();
    const refundable = payment.amountPaise - payment.refundedPaise;
    const amount = input.amountPaise ?? refundable;
    if (payment.status === 'failed' || amount <= 0 || amount > refundable) {
      throw errors.conflict('Nothing left to refund on this payment.');
    }
    try {
      await rp.api.refundPayment(payment.externalId, {
        amountPaise: amount,
        notes: { reason: input.reason.slice(0, 250), actor: input.actor.slice(0, 64) },
      });
      const fresh = await rp.api.fetchPayment(payment.externalId);
      const sub = payment.subscriptionId
        ? await this.deps.subscriptions.findById(payment.subscriptionId).lean<SubscriptionDoc>()
        : null;
      if (sub) await this.recordRazorpayPayment(sub, fresh);
    } catch (err) {
      this.providerError(err, 'refund');
    }
    this.deps.logger.info({ paymentId, amount, actor: input.actor }, 'payment refunded');
    const updated = await this.deps.payments.findById(paymentId).lean<PaymentDoc>();
    return paymentView(updated ?? payment);
  }

  /** Admin: give Premium for a number of days (support, testers). */
  async grant(
    userId: string,
    input: { days?: number; endsAt?: Date; reason: string; grantedBy: string },
  ) {
    const now = this.now();
    const endsAt = input.endsAt ?? new Date(now.getTime() + (input.days ?? 0) * DAY_MS);
    if (endsAt.getTime() <= now.getTime())
      throw errors.conflict('The end date must be in the future.');
    const doc = await this.deps.grants.create({
      userId: oid(userId),
      reason: input.reason,
      grantedBy: input.grantedBy,
      startsAt: now,
      endsAt,
      createdAt: now,
    });
    await this.deps.entitlements.invalidate(userId);
    return doc.toObject();
  }

  async revokeGrant(grantId: string): Promise<void> {
    const doc = await this.deps.grants
      .findOneAndUpdate({ _id: oid(grantId), revokedAt: null }, { $set: { revokedAt: this.now() } })
      .lean<GrantDoc>();
    await this.deps.entitlements.invalidate(doc?.userId.toHexString());
  }

  // ----- Payment history and receipts -----------------------------------------------------------

  async listPayments(userId: string): Promise<{ items: PaymentView[] }> {
    const docs = await this.deps.payments
      .find({ userId: oid(userId) })
      .sort({ paidAt: -1 })
      .limit(200)
      .lean<PaymentDoc[]>();
    return { items: docs.map(paymentView) };
  }

  async receiptPdf(userId: string, paymentId: string, locale: Locale) {
    if (!Types.ObjectId.isValid(paymentId)) throw errors.notFound();
    const payment = await this.deps.payments
      .findOne({ _id: oid(paymentId), userId: oid(userId) })
      .lean<PaymentDoc>();
    if (!payment || !paymentView(payment).receiptAvailable) throw errors.notFound();
    const user = await this.deps.users.findById(userId, { email: 1 }).lean();
    const pdf = await renderReceiptPdf(payment, user?.email ?? '', locale);
    return {
      pdf,
      filename: `nutrix-receipt-${payment.receiptNumber ?? payment._id.toHexString()}.pdf`,
    };
  }

  // ----- Account deletion ----------------------------------------------------------------------

  /** Deletion requested: stop future web renewals (access continues to the end of the period). */
  async onDeletionScheduled(userId: string): Promise<void> {
    if (!this.deps.razorpay) return;
    const subs = await this.deps.subscriptions
      .find({
        userId: oid(userId),
        provider: 'razorpay',
        status: { $in: ['active', 'grace', 'on_hold', 'paused'] },
      })
      .lean<SubscriptionDoc[]>();
    for (const s of subs) {
      if (s.cancelAtPeriodEnd && s.status === 'active') continue;
      await this.deps.razorpay.api.cancelSubscription(s.externalId, s.status === 'active');
      await this.deps.subscriptions.updateOne(
        { _id: s._id },
        { $set: { cancelAtPeriodEnd: true } },
      );
    }
    await this.deps.entitlements.invalidate(userId);
  }

  /**
   * Erasure: cancel anything that could still charge, then keep payment records (accounting)
   * without the person: user id removed, keyed hash instead. Grants, Play account id and ad
   * credits are deleted.
   */
  async eraseForUser(userId: string): Promise<void> {
    const uid = oid(userId);
    if (this.deps.razorpay) {
      const live = await this.deps.subscriptions
        .find({
          userId: uid,
          provider: 'razorpay',
          status: { $in: ['pending', 'active', 'grace', 'on_hold', 'paused'] },
        })
        .lean<SubscriptionDoc[]>();
      for (const s of live) {
        try {
          await this.deps.razorpay.api.cancelSubscription(s.externalId, false);
        } catch (err) {
          // Already cancelled/expired at Razorpay is fine; anything else retries the erasure.
          if (!(err instanceof RazorpayError && err.status === 400)) throw err;
        }
      }
    }
    const subjectHash = createHmac('sha256', this.deps.subjectPepper).update(userId).digest('hex');
    const now = this.now();
    await this.deps.subscriptions.updateMany(
      { userId: uid },
      { $set: { userId: null, subjectHash, erasedAt: now, purchaseToken: null } },
    );
    await this.deps.payments.updateMany(
      { userId: uid },
      { $set: { userId: null, subjectHash, erasedAt: now } },
    );
    await this.deps.grants.deleteMany({ userId: uid });
    await this.deps.customers.deleteMany({ userId: uid });
    await this.deps.entitlements.invalidate(userId);
  }

  // ----- Razorpay plan setup (npm run billing:razorpay:plans) ---------------------------------

  /**
   * Creates the Razorpay plans that don't exist yet (found by notes.nutrix_plan_id and price),
   * and stores their ids in system_config. Safe to run any number of times.
   */
  async ensureRazorpayPlans(): Promise<{
    mode: string;
    plans: Record<string, { id: string; created: boolean }>;
  }> {
    const rp = this.razorpay();
    const existing = await rp.api.listPlans();
    const result: Record<string, { id: string; created: boolean }> = {};
    const ids: Partial<Record<PlanId, string>> = {};
    for (const planId of PLAN_IDS) {
      const def = PLANS[planId];
      const match = existing.find((p) => {
        const notes = notesOf(p);
        return (
          notes.nutrix_plan_id === planId &&
          p.item.amount === def.amountPaise &&
          p.period === def.razorpay.period &&
          p.interval === def.razorpay.interval
        );
      });
      if (match) {
        ids[planId] = match.id;
        result[planId] = { id: match.id, created: false };
        continue;
      }
      const created = await rp.api.createPlan({
        period: def.razorpay.period,
        interval: def.razorpay.interval,
        amountPaise: def.amountPaise,
        name: `NutriX ${def.name.en}`,
        description: 'NutriX Premium (GST included)',
        notes: { nutrix_plan_id: planId, nutrix_price_paise: String(def.amountPaise) },
      });
      ids[planId] = created.id;
      result[planId] = { id: created.id, created: true };
    }
    await this.deps.config.set(
      `billing.razorpay.plans.${rp.mode}`,
      ids,
      `Razorpay plan ids (${rp.mode} mode), written by npm run billing:razorpay:plans`,
    );
    return { mode: rp.mode, plans: result };
  }
}
