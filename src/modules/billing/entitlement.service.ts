import { Types, type Model } from 'mongoose';
import type { Redis } from 'ioredis';
import type { AiTier } from '../../ai/quota.js';
import type { BillingProvider, GrantDoc, SubscriptionDoc } from './billing.models.js';
import {
  featuresFor,
  RAZORPAY_GRACE_DAYS,
  type PlanId,
  type TierFeatures,
} from './billing.plans.js';
import { whenRedisReady } from '../../core/redis/redis.js';

/**
 * Who has Premium, from every source (Razorpay, Google Play, staff grants). The highest active
 * source wins. Pure computation in `computeEntitlement`; the service adds a short cache.
 */

export const ENTITLEMENT_STATUSES = [
  'active',
  'grace',
  'on_hold',
  'paused',
  'cancelled',
  'expired',
] as const;
export type EntitlementStatus = (typeof ENTITLEMENT_STATUSES)[number];
export type EntitlementSource = BillingProvider | 'grant';

export interface Entitlement {
  tier: AiTier;
  source: EntitlementSource | null;
  status: EntitlementStatus | null;
  planId: PlanId | null;
  /** End of the paid period (or of the grant), ISO instant. */
  currentPeriodEnd: string | null;
  /** True when the subscription won't renew (access continues until currentPeriodEnd). */
  cancelAtPeriodEnd: boolean;
  /** Access continues until then while a failed renewal is retried. */
  graceUntil: string | null;
  features: TierFeatures;
}

/** Shown on /me and in login responses. */
export type EntitlementSummary = Pick<
  Entitlement,
  'tier' | 'status' | 'planId' | 'currentPeriodEnd' | 'cancelAtPeriodEnd'
>;

const DAY_MS = 86_400_000;
/** A subscription still "active" in our records after its period ended (a missed renewal
 * event) keeps access this long while reconciliation catches up. */
const STALE_ACTIVE_TOLERANCE_MS = RAZORPAY_GRACE_DAYS * DAY_MS;

type SubLike = Pick<
  SubscriptionDoc,
  | 'provider'
  | 'planId'
  | 'status'
  | 'currentPeriodEnd'
  | 'cancelAtPeriodEnd'
  | 'graceUntil'
  | 'updatedAt'
>;
type GrantLike = Pick<GrantDoc, 'startsAt' | 'endsAt' | 'revokedAt'>;

interface Candidate {
  entitled: boolean;
  rank: number;
  end: number;
  updated: number;
  view: Omit<Entitlement, 'tier' | 'features'>;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function fromSubscription(s: SubLike, now: number): Candidate | null {
  const end = s.currentPeriodEnd?.getTime() ?? 0;
  const grace = s.graceUntil?.getTime() ?? 0;
  const base = {
    source: s.provider,
    planId: s.planId,
    currentPeriodEnd: iso(s.currentPeriodEnd),
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    graceUntil: null as string | null,
  };
  const updated = s.updatedAt.getTime();
  const make = (entitled: boolean, status: EntitlementStatus, rank: number, extra = {}) => ({
    entitled,
    rank,
    end: Math.max(end, grace),
    updated,
    view: { ...base, status, ...extra },
  });

  switch (s.status) {
    case 'pending':
    case 'replaced':
      return null;
    case 'active':
      return end === 0 || now < end + STALE_ACTIVE_TOLERANCE_MS
        ? make(true, 'active', 3)
        : make(false, 'expired', 0);
    case 'grace':
      return now < grace
        ? make(true, 'grace', 1, { graceUntil: iso(s.graceUntil) })
        : make(false, 'on_hold', 0);
    case 'on_hold':
      return make(false, 'on_hold', 0);
    case 'paused':
      return make(false, 'paused', 0);
    case 'cancelled':
      return now < end
        ? make(true, 'cancelled', 2, { cancelAtPeriodEnd: true })
        : make(false, 'expired', 0);
    case 'expired':
      return make(false, 'expired', 0);
  }
}

function fromGrant(g: GrantLike, now: number): Candidate | null {
  if (g.revokedAt || g.startsAt.getTime() > now || g.endsAt.getTime() <= now) return null;
  return {
    entitled: true,
    rank: 3,
    end: g.endsAt.getTime(),
    updated: g.startsAt.getTime(),
    view: {
      source: 'grant',
      status: 'active',
      planId: null,
      currentPeriodEnd: iso(g.endsAt),
      cancelAtPeriodEnd: true,
      graceUntil: null,
    },
  };
}

export function computeEntitlement(
  subscriptions: readonly SubLike[],
  grants: readonly GrantLike[],
  at: Date,
): Entitlement {
  const now = at.getTime();
  const candidates = [
    ...subscriptions.map((s) => fromSubscription(s, now)),
    ...grants.map((g) => fromGrant(g, now)),
  ].filter((c): c is Candidate => c !== null);

  const entitled = candidates
    .filter((c) => c.entitled)
    .sort((a, b) => b.rank - a.rank || b.end - a.end);
  const best = entitled[0];
  if (best) return { tier: 'premium', ...best.view, features: featuresFor('premium') };

  // Free: still report the most recent subscription's state (e.g. "on hold: fix payment").
  const latest = candidates.sort((a, b) => b.updated - a.updated)[0];
  return {
    tier: 'free',
    source: latest?.view.source ?? null,
    status: latest?.view.status ?? null,
    planId: latest?.view.planId ?? null,
    currentPeriodEnd: latest?.view.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: latest?.view.cancelAtPeriodEnd ?? false,
    graceUntil: null,
    features: featuresFor('free'),
  };
}

export const summaryOf = (e: Entitlement): EntitlementSummary => ({
  tier: e.tier,
  status: e.status,
  planId: e.planId,
  currentPeriodEnd: e.currentPeriodEnd,
  cancelAtPeriodEnd: e.cancelAtPeriodEnd,
});

/** Short-lived cache shared by API and worker processes (Redis in production). */
export interface EntitlementCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  del(key: string): Promise<void>;
}

export class MemoryEntitlementCache implements EntitlementCache {
  private readonly map = new Map<string, { value: string; expiresAt: number }>();
  get(key: string) {
    const hit = this.map.get(key);
    if (!hit || hit.expiresAt <= Date.now()) {
      this.map.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(hit.value);
  }
  set(key: string, value: string, ttlSec: number) {
    this.map.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
    return Promise.resolve();
  }
  del(key: string) {
    this.map.delete(key);
    return Promise.resolve();
  }
}

/** Callers treat cache errors as misses; while Redis is disconnected they fail at once. */
export class RedisEntitlementCache implements EntitlementCache {
  constructor(private readonly redis: Redis) {}
  get(key: string) {
    return whenRedisReady(this.redis, () => this.redis.get(key));
  }
  async set(key: string, value: string, ttlSec: number) {
    await whenRedisReady(this.redis, () => this.redis.set(key, value, 'EX', ttlSec));
  }
  async del(key: string) {
    await whenRedisReady(this.redis, () => this.redis.del(key));
  }
}

const CACHE_TTL_SEC = 60;

export class EntitlementService {
  constructor(
    private readonly deps: {
      subscriptions: Model<SubscriptionDoc>;
      grants: Model<GrantDoc>;
      cache: EntitlementCache;
      prefix: string;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private key(userId: string) {
    return `${this.deps.prefix}:entitlement:${userId}`;
  }

  /** Recomputed from the database (no cache). */
  async compute(userId: string): Promise<Entitlement> {
    const uid = new Types.ObjectId(userId);
    const [subs, grants] = await Promise.all([
      this.deps.subscriptions
        .find(
          { userId: uid },
          {
            provider: 1,
            planId: 1,
            status: 1,
            currentPeriodEnd: 1,
            cancelAtPeriodEnd: 1,
            graceUntil: 1,
            updatedAt: 1,
          },
        )
        .sort({ updatedAt: -1 })
        .limit(20)
        .lean<SubLike[]>(),
      this.deps.grants
        .find({ userId: uid, revokedAt: null }, { startsAt: 1, endsAt: 1, revokedAt: 1 })
        .lean<GrantLike[]>(),
    ]);
    return computeEntitlement(subs, grants, this.now());
  }

  /** Cached for a minute; every billing change calls `invalidate`. */
  async entitlementFor(userId: string): Promise<Entitlement> {
    const key = this.key(userId);
    try {
      const hit = await this.deps.cache.get(key);
      if (hit) {
        const cached = JSON.parse(hit) as Entitlement;
        // A cached premium answer must not outlive the access it describes.
        const until = cached.graceUntil ?? cached.currentPeriodEnd;
        if (cached.tier === 'free' || !until || new Date(until) > this.now()) return cached;
      }
    } catch {
      // Cache trouble never blocks the answer.
    }
    const fresh = await this.compute(userId);
    await this.deps.cache.set(key, JSON.stringify(fresh), CACHE_TTL_SEC).catch(() => undefined);
    return fresh;
  }

  async tierOf(userId: string): Promise<AiTier> {
    return (await this.entitlementFor(userId)).tier;
  }

  async invalidate(userId: string | null | undefined): Promise<void> {
    if (!userId) return;
    await this.deps.cache.del(this.key(userId)).catch(() => undefined);
  }
}
