import { Types, type Model } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import { PLANS, type PlanId } from '../billing/billing.plans.js';
import { STEP_IDS } from '../profile/onboarding.steps.js';
import type { ActivityDayDoc, AnalyticsDailyDoc } from './admin.models.js';

/**
 * Product analytics: one row of aggregate numbers per India-time day in `analytics_daily`,
 * computed nightly (and by `npm run analytics:backfill`). Never stores per-user data; the only
 * per-user input is `activity_days` (one row per active day, kept 400 days) for DAU/WAU/MAU.
 */

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
export const MAX_ANALYTICS_RANGE_DAYS = 400;

/** 'YYYY-MM-DD' of the India-time day containing `at`. */
export const istDay = (at: Date): string =>
  new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
/** UTC instant when the India-time day starts. */
export const istDayStart = (day: string): Date =>
  new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS);
export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export const ANALYTICS_METRICS = [
  'dau',
  'wau',
  'mau',
  'registrations',
  ...STEP_IDS.map((s) => `funnel_${s}` as const),
  'onboardingCompleted',
  'conversions',
  'premiumSubscriptions',
  'mrrPaise',
  'churnedSubscriptions',
  'churnRatePct',
  'refunds',
  'refundedPaise',
  'aiMessages',
  'aiCalls',
  'aiSpendMicroUsd',
  'mealPlansGenerated',
  'workoutPlansGenerated',
  'logs',
  'logsPerActiveUser',
] as const;
export type AnalyticsMetric = (typeof ANALYTICS_METRICS)[number];

/** Collections counted as "logs" (things users record). */
const LOG_COLLECTIONS = [
  'food_log_entries',
  'water_entries',
  'workout_sessions',
  'body_metrics',
  'sleep_logs',
  'step_logs',
] as const;

/** A monthly-equivalent price in paise (yearly / 12), for MRR. */
export function monthlyPaise(planId: PlanId): number {
  const p = PLANS[planId];
  return p.period === 'yearly' ? Math.round(p.amountPaise / 12) : p.amountPaise;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface RawCollection {
  countDocuments(filter: object): Promise<number>;
  aggregate<T>(pipeline: object[]): { toArray(): Promise<T[]> };
  find(filter: object, options?: object): { toArray(): Promise<Record<string, unknown>[]> };
  updateOne(filter: object, update: object): Promise<unknown>;
}

export interface AnalyticsDeps {
  activity: Model<ActivityDayDoc>;
  daily: Model<AnalyticsDailyDoc>;
  /** The raw collection by name (users, profiles, subscriptions, …). */
  collection: (name: string) => RawCollection;
  logger: Logger;
  now?: () => Date;
}

export class AnalyticsService {
  constructor(private readonly deps: AnalyticsDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Records that a user was active today (sign-in or token refresh). Cheap and idempotent. */
  async recordActivity(userId: string): Promise<void> {
    const now = this.now();
    const day = istDay(now);
    const uid = new Types.ObjectId(userId);
    const res = await this.deps.activity.updateOne(
      { userId: uid, day },
      { $setOnInsert: { userId: uid, day, at: now } },
      { upsert: true },
    );
    if (res.upsertedCount === 1) {
      await this.deps.collection('users').updateOne({ _id: uid }, { $set: { lastActiveAt: now } });
    }
  }

  /** Computes (or recomputes) one day's aggregates. */
  async computeDay(day: string): Promise<Record<AnalyticsMetric, number>> {
    const start = istDayStart(day);
    const end = istDayStart(addDays(day, 1));
    const window = { $gte: start, $lt: end };
    const c = this.deps.collection;

    const distinctUsers = async (fromDay: string) => {
      const rows = await this.deps.activity.aggregate<{ n: number }>([
        { $match: { day: { $gte: fromDay, $lte: day } } },
        { $group: { _id: '$userId' } },
        { $count: 'n' },
      ]);
      return rows[0]?.n ?? 0;
    };
    const [dau, wau, mau] = await Promise.all([
      this.deps.activity.countDocuments({ day }),
      distinctUsers(addDays(day, -6)),
      distinctUsers(addDays(day, -29)),
    ]);

    // Registration cohort and how far through onboarding it got.
    const cohort = await c('users')
      .find({ createdAt: window, role: 'user' }, { projection: { _id: 1 } })
      .toArray();
    const ids = cohort.map((u) => u._id);
    const profiles = ids.length
      ? await c('profiles')
          .find({ userId: { $in: ids } }, { projection: { onboarding: 1 } })
          .toArray()
      : [];
    const funnel = Object.fromEntries(STEP_IDS.map((s) => [`funnel_${s}`, 0])) as Record<
      string,
      number
    >;
    for (const p of profiles) {
      const steps = (p.onboarding as { completedSteps?: string[] } | undefined)?.completedSteps;
      for (const s of steps ?? []) {
        const key = `funnel_${s}`;
        if (key in funnel) funnel[key] = (funnel[key] ?? 0) + 1;
      }
    }
    const onboardingCompleted = await c('profiles').countDocuments({
      'onboarding.completedAt': window,
    });

    // First-ever paid subscription started this day = a free → premium conversion.
    const conv = await c('subscriptions')
      .aggregate<{ n: number }>([
        {
          $match: { userId: { $ne: null }, startedAt: { $ne: null }, testPurchase: { $ne: true } },
        },
        { $group: { _id: '$userId', first: { $min: '$startedAt' } } },
        { $match: { first: window } },
        { $count: 'n' },
      ])
      .toArray();

    const activeAt = (at: Date) => ({
      startedAt: { $lte: at },
      status: { $nin: ['pending'] },
      testPurchase: { $ne: true },
      $or: [{ endedAt: null }, { endedAt: { $gt: at } }],
    });
    const active = await c('subscriptions')
      .aggregate<{ _id: PlanId; n: number }>([
        { $match: activeAt(end) },
        { $group: { _id: '$planId', n: { $sum: 1 } } },
      ])
      .toArray();
    let mrrPaise = 0;
    let premiumSubscriptions = 0;
    for (const row of active) {
      if (!(row._id in PLANS)) continue;
      premiumSubscriptions += row.n;
      mrrPaise += row.n * monthlyPaise(row._id);
    }
    const activeAtStart = await c('subscriptions').countDocuments(activeAt(start));
    const churnedSubscriptions = await c('subscriptions').countDocuments({
      endedAt: window,
      status: { $in: ['cancelled', 'expired'] },
      testPurchase: { $ne: true },
    });

    const refundRows = await c('payments')
      .aggregate<{ n: number; paise: number }>([
        { $match: { refundedPaise: { $gt: 0 }, updatedAt: window } },
        { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: '$refundedPaise' } } },
      ])
      .toArray();

    const ai = await c('ai_usage')
      .aggregate<{ _id: string; calls: number; ok: number; cost: number }>([
        { $match: { createdAt: window } },
        {
          $group: {
            _id: '$feature',
            calls: { $sum: 1 },
            ok: { $sum: { $cond: [{ $eq: ['$outcome', 'ok'] }, 1, 0] } },
            cost: { $sum: '$costMicroUsd' },
          },
        },
      ])
      .toArray();

    const [mealPlansGenerated, workoutPlansGenerated, ...logCounts] = await Promise.all([
      c('meal_plans').countDocuments({ createdAt: window }),
      c('workout_plans').countDocuments({ createdAt: window }),
      ...LOG_COLLECTIONS.map((name) => c(name).countDocuments({ createdAt: window })),
    ]);
    const logs = logCounts.reduce((a, b) => a + b, 0);

    return {
      dau,
      wau,
      mau,
      registrations: ids.length,
      ...funnel,
      onboardingCompleted,
      conversions: conv[0]?.n ?? 0,
      premiumSubscriptions,
      mrrPaise,
      churnedSubscriptions,
      churnRatePct: activeAtStart ? round2((churnedSubscriptions / activeAtStart) * 100) : 0,
      refunds: refundRows[0]?.n ?? 0,
      refundedPaise: refundRows[0]?.paise ?? 0,
      aiMessages: ai.find((r) => r._id === 'coach_chat')?.ok ?? 0,
      aiCalls: ai.reduce((a, r) => a + r.calls, 0),
      aiSpendMicroUsd: ai.reduce((a, r) => a + r.cost, 0),
      mealPlansGenerated,
      workoutPlansGenerated,
      logs,
      logsPerActiveUser: dau ? round2(logs / dau) : 0,
    } as Record<AnalyticsMetric, number>;
  }

  async rollUp(day: string): Promise<Record<AnalyticsMetric, number>> {
    const metrics = await this.computeDay(day);
    await this.deps.daily.updateOne(
      { day },
      { $set: { day, metrics, computedAt: this.now() } },
      { upsert: true },
    );
    return metrics;
  }

  /** Nightly: yesterday (final) and the day before (late events). */
  async nightly(): Promise<string[]> {
    const today = istDay(this.now());
    const days = [addDays(today, -2), addDays(today, -1)];
    for (const d of days) await this.rollUp(d);
    this.deps.logger.info({ days }, 'analytics rolled up');
    return days;
  }

  async backfill(from: string, to: string): Promise<number> {
    let n = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      await this.rollUp(d);
      n += 1;
    }
    return n;
  }

  async query(from: string, to: string, metrics?: readonly AnalyticsMetric[]) {
    if (from > to) throw errors.validation([{ path: 'query.from', message: 'must be before to' }]);
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
    if (span > MAX_ANALYTICS_RANGE_DAYS) {
      throw errors.validation([
        { path: 'query.to', message: `at most ${MAX_ANALYTICS_RANGE_DAYS} days per request` },
      ]);
    }
    const wanted = metrics?.length ? metrics : ANALYTICS_METRICS;
    const rows = await this.deps.daily
      .find({ day: { $gte: from, $lte: to } })
      .sort({ day: 1 })
      .lean<AnalyticsDailyDoc[]>();
    const series = rows.map((r) => ({
      day: r.day,
      computedAt: r.computedAt.toISOString(),
      values: Object.fromEntries(wanted.map((m) => [m, r.metrics[m] ?? null])),
    }));
    const have = new Set(rows.map((r) => r.day));
    const missingDays: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) if (!have.has(d)) missingDays.push(d);
    return { from, to, metrics: [...wanted], series, missingDays, timezone: 'Asia/Kolkata' };
  }
}
