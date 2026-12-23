import { createHmac } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import type { AiUsageDoc } from '../../ai/usage.model.js';
import { errors } from '../../core/http/errors.js';
import type {
  BillingEventDoc,
  BillingProvider,
  PaymentDoc,
  PaymentStatus,
  SubscriptionDoc,
  SubscriptionStatus,
} from '../billing/billing.models.js';
import { decodeCursor, encodeCursor } from './cursor.js';

/** Staff views of subscriptions, payments and AI spend (no personal data beyond user ids). */

const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw errors.notFound();
  return new Types.ObjectId(id);
};

export function subscriptionAdminView(s: SubscriptionDoc) {
  return {
    id: s._id.toHexString(),
    userId: s.userId?.toHexString() ?? null,
    provider: s.provider,
    externalId: s.externalId,
    planId: s.planId,
    status: s.status,
    providerStatus: s.providerStatus,
    currentPeriodStart: s.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    autoRenewing: s.autoRenewing,
    graceUntil: s.graceUntil?.toISOString() ?? null,
    startedAt: s.startedAt?.toISOString() ?? null,
    endedAt: s.endedAt?.toISOString() ?? null,
    testPurchase: s.testPurchase,
    lastSyncedAt: s.lastSyncedAt.toISOString(),
    createdAt: s.createdAt.toISOString(),
  };
}

export function paymentAdminView(p: PaymentDoc) {
  return {
    id: p._id.toHexString(),
    userId: p.userId?.toHexString() ?? null,
    provider: p.provider,
    externalId: p.externalId,
    subscriptionId: p.subscriptionId?.toHexString() ?? null,
    planId: p.planId,
    amountPaise: p.amountPaise,
    refundedPaise: p.refundedPaise,
    refundablePaise: p.provider === 'razorpay' ? Math.max(0, p.amountPaise - p.refundedPaise) : 0,
    currency: p.currency,
    status: p.status,
    method: p.method,
    failureReason: p.failureReason,
    paidAt: p.paidAt.toISOString(),
    receiptNumber: p.receiptNumber,
  };
}

function page<T extends { _id: Types.ObjectId }>(docs: T[], limit: number) {
  const items = docs.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: docs.length > limit && last ? encodeCursor({ id: last._id.toHexString() }) : null,
  };
}

export class AdminBillingService {
  constructor(
    private readonly deps: {
      subscriptions: Model<SubscriptionDoc>;
      payments: Model<PaymentDoc>;
      events: Model<BillingEventDoc>;
    },
  ) {}

  async listSubscriptions(q: {
    provider?: BillingProvider | undefined;
    status?: SubscriptionStatus | undefined;
    userId?: string | undefined;
    planId?: string | undefined;
    cursor?: string | undefined;
    limit: number;
  }) {
    const filter: Record<string, unknown> = {};
    if (q.provider) filter.provider = q.provider;
    if (q.status) filter.status = q.status;
    if (q.planId) filter.planId = q.planId;
    if (q.userId) filter.userId = oid(q.userId);
    const c = decodeCursor(q.cursor);
    if (c) filter._id = { $lt: new Types.ObjectId(c.id) };
    const docs = await this.deps.subscriptions
      .find(filter)
      .sort({ _id: -1 })
      .limit(q.limit + 1)
      .lean<SubscriptionDoc[]>();
    const p = page(docs, q.limit);
    return { items: p.items.map(subscriptionAdminView), nextCursor: p.nextCursor };
  }

  async subscription(id: string) {
    const s = await this.deps.subscriptions.findById(oid(id)).lean<SubscriptionDoc>();
    if (!s) throw errors.notFound();
    const [payments, events] = await Promise.all([
      this.deps.payments
        .find({ subscriptionId: s._id })
        .sort({ paidAt: -1 })
        .limit(100)
        .lean<PaymentDoc[]>(),
      // Play events are keyed by a token hash, Razorpay ones by the subscription id.
      s.provider === 'razorpay'
        ? this.deps.events
            .find({ provider: 'razorpay', externalId: s.externalId })
            .sort({ receivedAt: -1 })
            .limit(50)
            .lean<BillingEventDoc[]>()
        : Promise.resolve([] as BillingEventDoc[]),
    ]);
    return {
      ...subscriptionAdminView(s),
      payments: payments.map(paymentAdminView),
      events: events.map((e) => ({
        id: e._id.toHexString(),
        type: e.type,
        state: e.state,
        error: e.error,
        receivedAt: e.receivedAt.toISOString(),
        processedAt: e.processedAt?.toISOString() ?? null,
      })),
    };
  }

  async listPayments(q: {
    provider?: BillingProvider | undefined;
    status?: PaymentStatus | undefined;
    userId?: string | undefined;
    from?: Date | undefined;
    to?: Date | undefined;
    cursor?: string | undefined;
    limit: number;
  }) {
    const filter: Record<string, unknown> = {};
    if (q.provider) filter.provider = q.provider;
    if (q.status) filter.status = q.status;
    if (q.userId) filter.userId = oid(q.userId);
    if (q.from || q.to) {
      filter.paidAt = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lt: q.to } : {}) };
    }
    const c = decodeCursor(q.cursor);
    if (c) filter._id = { $lt: new Types.ObjectId(c.id) };
    const docs = await this.deps.payments
      .find(filter)
      .sort({ _id: -1 })
      .limit(q.limit + 1)
      .lean<PaymentDoc[]>();
    const p = page(docs, q.limit);
    return { items: p.items.map(paymentAdminView), nextCursor: p.nextCursor };
  }

  async payment(id: string) {
    const p = await this.deps.payments.findById(oid(id)).lean<PaymentDoc>();
    if (!p) throw errors.notFound();
    return paymentAdminView(p);
  }
}

/** AI usage and cost, aggregated. Top users appear as stable pseudonyms, never ids. */
export class AdminAiService {
  constructor(
    private readonly deps: {
      usage: Model<AiUsageDoc>;
      /** Key for the pseudonyms (so they can't be reversed without the server secret). */
      pseudonymKey: Buffer;
      status: () => Promise<{
        configured: boolean;
        killSwitch: boolean;
        unavailableReason: string | null;
        dailyBudgetUsd: number;
        spentTodayUsd: number;
        routing: { default: string; escalation: string };
      }>;
    },
  ) {}

  pseudonym(userId: string): string {
    return `u_${createHmac('sha256', this.deps.pseudonymKey).update(userId).digest('hex').slice(0, 12)}`;
  }

  async usage(from: Date, to: Date) {
    if (to.getTime() <= from.getTime()) {
      throw errors.validation([{ path: 'query.to', message: 'must be after from' }]);
    }
    if (to.getTime() - from.getTime() > 400 * 86_400_000) {
      throw errors.validation([{ path: 'query.to', message: 'at most 400 days per request' }]);
    }
    const match = { createdAt: { $gte: from, $lt: to } };
    const [byDay, byFeatureModel, top, totals] = await Promise.all([
      this.deps.usage.aggregate<{ _id: string; calls: number; cost: number; ok: number }>([
        { $match: match },
        {
          $group: {
            _id: { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: 'UTC' } },
            calls: { $sum: 1 },
            ok: { $sum: { $cond: [{ $eq: ['$outcome', 'ok'] }, 1, 0] } },
            cost: { $sum: '$costMicroUsd' },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      this.deps.usage.aggregate<{
        _id: { feature: string; model: string };
        calls: number;
        cost: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
      }>([
        { $match: match },
        {
          $group: {
            _id: { feature: '$feature', model: '$model' },
            calls: { $sum: 1 },
            cost: { $sum: '$costMicroUsd' },
            inputTokens: { $sum: '$inputTokens' },
            outputTokens: { $sum: '$outputTokens' },
            cacheReadTokens: { $sum: '$cacheReadInputTokens' },
          },
        },
        { $sort: { cost: -1 } },
      ]),
      this.deps.usage.aggregate<{ _id: Types.ObjectId; calls: number; cost: number }>([
        { $match: match },
        { $group: { _id: '$userId', calls: { $sum: 1 }, cost: { $sum: '$costMicroUsd' } } },
        { $sort: { cost: -1 } },
        { $limit: 20 },
      ]),
      this.deps.usage.aggregate<{ calls: number; cost: number; users: Types.ObjectId[] }>([
        { $match: match },
        {
          $group: {
            _id: null,
            calls: { $sum: 1 },
            cost: { $sum: '$costMicroUsd' },
            users: { $addToSet: '$userId' },
          },
        },
      ]),
    ]);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      totals: {
        calls: totals[0]?.calls ?? 0,
        costMicroUsd: totals[0]?.cost ?? 0,
        users: totals[0]?.users.length ?? 0,
      },
      byDay: byDay.map((d) => ({
        day: d._id,
        calls: d.calls,
        okCalls: d.ok,
        costMicroUsd: d.cost,
      })),
      byFeatureModel: byFeatureModel.map((r) => ({
        feature: r._id.feature,
        model: r._id.model,
        calls: r.calls,
        costMicroUsd: r.cost,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cacheReadTokens: r.cacheReadTokens,
      })),
      topUsers: top.map((t) => ({
        user: this.pseudonym(t._id.toHexString()),
        calls: t.calls,
        costMicroUsd: t.cost,
      })),
      status: await this.deps.status(),
    };
  }
}
