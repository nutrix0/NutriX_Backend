import { AppError, ErrorCode } from '../core/http/errors.js';
import type { AiCounterStore } from './counters.js';
import type { AiFeature } from './types.js';
import { expiryFor, windowOf, type QuotaPeriod } from './windows.js';

export const AI_TIERS = ['free', 'premium'] as const;
export type AiTier = (typeof AI_TIERS)[number];

export interface QuotaRule {
  /** Rules with the same bucket share one counter (free users' plans share "plan"). */
  bucket: string;
  period: QuotaPeriod;
  limit: number;
}

/**
 * Per-tier AI quotas (UTC windows). Everyone is on `free` until subscriptions ship (Phase 9).
 * Template plans and swaps are never counted.
 */
export const AI_QUOTAS: Record<AiTier, Record<AiFeature, readonly QuotaRule[]>> = {
  free: {
    coach_chat: [{ bucket: 'chat', period: 'day', limit: 10 }],
    meal_plan: [{ bucket: 'plan', period: 'week', limit: 1 }],
    workout_plan: [{ bucket: 'plan', period: 'week', limit: 1 }],
  },
  premium: {
    coach_chat: [
      { bucket: 'chat', period: 'day', limit: 30 },
      { bucket: 'chat', period: 'month', limit: 400 },
    ],
    meal_plan: [{ bucket: 'meal_plan', period: 'week', limit: 4 }],
    workout_plan: [{ bucket: 'workout_plan', period: 'week', limit: 1 }],
  },
};

export interface QuotaView {
  feature: AiFeature;
  period: QuotaPeriod;
  limit: number;
  used: number;
  remaining: number;
  resetAt: string;
}

export class AiQuotaService {
  constructor(
    private readonly deps: {
      store: AiCounterStore;
      prefix: string;
      /** Subscription lookup; Phase 9 replaces the default. */
      tierOf?: (userId: string) => Promise<AiTier>;
      /** Admin setting (ai.quotas); falls back to AI_QUOTAS. */
      rules?: () => Promise<Record<AiTier, Record<AiFeature, readonly QuotaRule[]>>>;
      now?: () => Date;
    },
  ) {}

  private async table() {
    return this.deps.rules ? await this.deps.rules() : AI_QUOTAS;
  }

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  tierOf(userId: string): Promise<AiTier> {
    return this.deps.tierOf?.(userId) ?? Promise.resolve('free');
  }

  private slots(userId: string, rules: readonly QuotaRule[]) {
    const now = this.now();
    return rules.map((rule) => {
      const window = windowOf(rule.period, now);
      return {
        rule,
        window,
        key: `${this.deps.prefix}:ai:quota:${userId}:${rule.bucket}:${window.key}`,
      };
    });
  }

  /** Counts one use, or throws 429 AI_QUOTA_EXCEEDED (with Retry-After) without counting. */
  async consume(userId: string, feature: AiFeature): Promise<void> {
    const rules = (await this.table())[await this.tierOf(userId)][feature];
    const slots = this.slots(userId, rules);
    const counts = await this.deps.store.add(
      slots.map((s) => ({ key: s.key, expireAt: expiryFor(s.window) })),
      1,
    );
    const exceeded = slots.filter((s, i) => (counts[i] ?? 0) > s.rule.limit);
    if (!exceeded.length) return;
    await this.deps.store.add(
      slots.map((s) => ({ key: s.key, expireAt: expiryFor(s.window) })),
      -1,
    );
    const resetAt = new Date(Math.max(...exceeded.map((s) => s.window.resetAt.getTime())));
    const retryAfter = Math.max(1, Math.ceil((resetAt.getTime() - this.now().getTime()) / 1000));
    throw new AppError(429, ErrorCode.AI_QUOTA_EXCEEDED, {
      detail: `You have used your AI allowance for this ${exceeded[0]?.rule.period ?? 'period'}. It resets at ${resetAt.toISOString()}.`,
      headers: { 'Retry-After': String(retryAfter), 'AI-Quota-Reset': resetAt.toISOString() },
    });
  }

  /** Gives a use back (the job never reached the model). */
  async refund(userId: string, feature: AiFeature): Promise<void> {
    const rules = (await this.table())[await this.tierOf(userId)][feature];
    const slots = this.slots(userId, rules);
    await this.deps.store.add(
      slots.map((s) => ({ key: s.key, expireAt: expiryFor(s.window) })),
      -1,
    );
  }

  async status(userId: string): Promise<{ tier: AiTier; quotas: QuotaView[] }> {
    const tier = await this.tierOf(userId);
    const table = await this.table();
    const entries = (Object.entries(table[tier]) as [AiFeature, readonly QuotaRule[]][]).flatMap(
      ([feature, rules]) => this.slots(userId, rules).map((s) => ({ feature, ...s })),
    );
    const counts = await this.deps.store.get(entries.map((e) => e.key));
    return {
      tier,
      quotas: entries.map((e, i) => {
        const used = Math.max(0, Math.min(counts[i] ?? 0, e.rule.limit));
        return {
          feature: e.feature,
          period: e.rule.period,
          limit: e.rule.limit,
          used,
          remaining: e.rule.limit - used,
          resetAt: e.window.resetAt.toISOString(),
        };
      }),
    };
  }
}
