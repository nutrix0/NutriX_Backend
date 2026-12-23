import { Types, type Model } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import type { SessionService } from '../auth/session.service.js';
import type { GrantDoc, PaymentDoc, SubscriptionDoc } from '../billing/billing.models.js';
import type { BillingService } from '../billing/billing.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { PrivacyService } from '../privacy/privacy.service.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { UserModel } from '../users/user.model.js';
import type { Role } from '../users/roles.js';
import type { StaffAuthService } from './staff-auth.service.js';
import { decodeCursor, encodeCursor } from './cursor.js';

/**
 * Staff view of user accounts. Email and name are masked unless revealed (users:pii:read,
 * step-up, reason, audited). Health data (body metrics, logs' contents, health profile) is never
 * shown; only counts of activity.
 */

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  const keep = (s: string, n: number) => (s.length <= n ? s.slice(0, 1) : s.slice(0, n));
  return `${keep(local, 2)}•••@${keep(host, 1)}•••${tld}`;
}

export function maskName(name: string | null): string | null {
  if (!name) return null;
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `${w.slice(0, 1)}•••`)
    .join(' ');
}

interface UserRow {
  _id: Types.ObjectId;
  email: string;
  role: Role;
  status: 'active' | 'suspended' | 'pending_deletion';
  locale: 'en' | 'hi';
  dob: Date;
  timezone: string;
  emailVerifiedAt?: Date | null;
  authProviders?: { provider: string }[];
  lastLoginAt?: Date;
  lastActiveAt?: Date;
  createdAt: Date;
}

interface Counter {
  countDocuments(filter: object): Promise<number>;
}

export interface AdminUsersDeps {
  users: UserModel;
  sessions: SessionService;
  staffAuth: StaffAuthService;
  entitlements: EntitlementService;
  consents: ConsentService;
  profiles: ProfileService;
  privacy: PrivacyService;
  billing: BillingService;
  subscriptions: Model<SubscriptionDoc>;
  payments: Model<PaymentDoc>;
  grants: Model<GrantDoc>;
  /** Collections whose documents are counted (never read) for the activity summary. */
  activityCollections: Record<string, Counter>;
  now?: () => Date;
}

export type Tier = 'free' | 'premium';

const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw errors.notFound();
  return new Types.ObjectId(id);
};

const listView = (u: UserRow, tier: Tier) => ({
  id: u._id.toHexString(),
  email: maskEmail(u.email),
  role: u.role,
  status: u.status,
  tier,
  locale: u.locale,
  createdAt: u.createdAt.toISOString(),
  lastActiveAt: u.lastActiveAt?.toISOString() ?? null,
});

export class AdminUsersService {
  constructor(private readonly deps: AdminUsersDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Users who might be Premium (each then confirmed through the entitlement rules). */
  private async premiumCandidates(): Promise<Types.ObjectId[]> {
    const now = this.now();
    const [subs, grants] = await Promise.all([
      this.deps.subscriptions.distinct('userId', {
        userId: { $ne: null },
        status: { $in: ['active', 'grace', 'on_hold', 'paused', 'cancelled'] },
        $or: [
          { currentPeriodEnd: { $gt: now } },
          { graceUntil: { $gt: now } },
          { status: 'active' },
        ],
      }),
      this.deps.grants.distinct('userId', {
        revokedAt: null,
        startsAt: { $lte: now },
        endsAt: { $gt: now },
      }),
    ]);
    const all = new Map<string, Types.ObjectId>();
    for (const id of [...subs, ...grants] as Types.ObjectId[]) all.set(id.toHexString(), id);
    const ids = [...all.values()];
    const tiers = await Promise.all(
      ids.map((id) => this.deps.entitlements.tierOf(id.toHexString())),
    );
    return ids.filter((_, i) => tiers[i] === 'premium');
  }

  async search(q: {
    q?: string | undefined;
    role?: Role | undefined;
    status?: UserRow['status'] | undefined;
    tier?: Tier | undefined;
    createdFrom?: Date | undefined;
    createdTo?: Date | undefined;
    cursor?: string | undefined;
    limit: number;
  }) {
    const filter: Record<string, unknown> = {};
    if (q.q) {
      const term = q.q.trim();
      // Exact match only: an email or an id. No partial search over PII.
      if (Types.ObjectId.isValid(term) && /^[a-f0-9]{24}$/i.test(term))
        filter._id = new Types.ObjectId(term);
      else filter.email = term.toLowerCase();
    }
    if (q.role) filter.role = q.role;
    if (q.status) filter.status = q.status;
    if (q.createdFrom || q.createdTo) {
      filter.createdAt = {
        ...(q.createdFrom ? { $gte: q.createdFrom } : {}),
        ...(q.createdTo ? { $lt: q.createdTo } : {}),
      };
    }
    const and: object[] = [];
    if (q.tier) {
      const premium = await this.premiumCandidates();
      and.push({ _id: q.tier === 'premium' ? { $in: premium } : { $nin: premium } });
    }
    const c = decodeCursor(q.cursor);
    if (c) and.push({ _id: { $lt: new Types.ObjectId(c.id) } });
    if (and.length) filter.$and = and;
    const rows = await this.deps.users
      .find(filter, { email: 1, role: 1, status: 1, locale: 1, createdAt: 1, lastActiveAt: 1 })
      .sort({ _id: -1 })
      .limit(q.limit + 1)
      .lean<UserRow[]>();
    const page = rows.slice(0, q.limit);
    const tiers = await Promise.all(
      page.map((u) => this.deps.entitlements.tierOf(u._id.toHexString())),
    );
    const last = page.at(-1);
    return {
      items: page.map((u, i) => listView(u, tiers[i] as Tier)),
      nextCursor:
        rows.length > q.limit && last ? encodeCursor({ id: last._id.toHexString() }) : null,
    };
  }

  private async load(userId: string): Promise<UserRow> {
    const u = await this.deps.users.findById(oid(userId)).lean<UserRow>();
    if (!u) throw errors.notFound();
    return u;
  }

  async detail(userId: string) {
    const u = await this.load(userId);
    const id = u._id.toHexString();
    const [entitlement, sessions, consents, profile, deletion, grants, activity] =
      await Promise.all([
        this.deps.entitlements.entitlementFor(id),
        this.deps.sessions.listActive(id),
        this.deps.consents.current(id),
        this.deps.profiles.summary(id),
        this.deps.privacy.scheduledFor(id),
        this.deps.grants
          .find({ userId: u._id })
          .sort({ createdAt: -1 })
          .limit(20)
          .lean<GrantDoc[]>(),
        this.activityCounts(u._id),
      ]);
    return {
      ...listView(u, entitlement.tier),
      displayName: maskName(profile.displayName),
      timezone: u.timezone,
      emailVerified: Boolean(u.emailVerifiedAt),
      signInMethods: [...new Set((u.authProviders ?? []).map((p) => p.provider))],
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      onboarding: profile.onboarding,
      entitlement: {
        tier: entitlement.tier,
        source: entitlement.source,
        status: entitlement.status,
        planId: entitlement.planId,
        currentPeriodEnd: entitlement.currentPeriodEnd,
        cancelAtPeriodEnd: entitlement.cancelAtPeriodEnd,
      },
      grants: grants.map((g) => ({
        id: g._id.toHexString(),
        reason: g.reason,
        grantedBy: g.grantedBy,
        startsAt: g.startsAt.toISOString(),
        endsAt: g.endsAt.toISOString(),
        revokedAt: g.revokedAt?.toISOString() ?? null,
      })),
      sessions: sessions.map((s) => ({
        id: s._id.toHexString(),
        platform: (s.device as { platform?: string } | undefined)?.platform ?? 'unknown',
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastUsedAt.toISOString(),
      })),
      consents: consents.map((c) => ({
        purpose: c.purpose,
        granted: c.granted,
        noticeVersion: c.noticeVersion,
        updatedAt: c.updatedAt?.toISOString() ?? null,
      })),
      deletionScheduledFor: deletion?.toISOString() ?? null,
      activity,
    };
  }

  private async activityCounts(userId: Types.ObjectId) {
    const entries = await Promise.all(
      Object.entries(this.deps.activityCollections).map(
        async ([name, model]) => [name, await model.countDocuments({ userId })] as const,
      ),
    );
    return Object.fromEntries(entries) as Record<string, number>;
  }

  /** Unmasked contact details. The route requires users:pii:read, step-up and a reason. */
  async reveal(userId: string) {
    const u = await this.load(userId);
    const profile = await this.deps.profiles.summary(u._id.toHexString());
    return {
      id: u._id.toHexString(),
      email: u.email,
      phone: null,
      displayName: profile.displayName,
      dob: u.dob.toISOString().slice(0, 10),
    };
  }

  private assertCanActOn(actorId: string, target: UserRow) {
    if (actorId === target._id.toHexString()) {
      throw errors.conflict("You can't do this to your own account.");
    }
    if (target.role === 'super_admin') {
      throw errors.conflict(
        'Super admin accounts can only be changed by changing their role first.',
      );
    }
  }

  async suspend(actorId: string, userId: string) {
    const u = await this.load(userId);
    this.assertCanActOn(actorId, u);
    if (u.status === 'suspended') throw errors.conflict('This account is already suspended.');
    if (u.status !== 'active') throw errors.conflict('This account is scheduled for deletion.');
    await this.deps.users.updateOne(
      { _id: u._id, status: 'active' },
      { $set: { status: 'suspended' } },
    );
    await this.deps.sessions.revokeAllForUser(userId, 'account_suspended');
    await this.deps.staffAuth.dropAdminSessions(userId);
    return { before: u.status, after: 'suspended' as const };
  }

  async unsuspend(userId: string) {
    const u = await this.load(userId);
    if (u.status !== 'suspended') throw errors.conflict('This account is not suspended.');
    await this.deps.users.updateOne(
      { _id: u._id, status: 'suspended' },
      { $set: { status: 'active' } },
    );
    return { before: u.status, after: 'active' as const };
  }

  async forceLogout(actorId: string, userId: string) {
    const u = await this.load(userId);
    if (actorId === u._id.toHexString()) throw errors.conflict('Use sign out instead.');
    const active = await this.deps.sessions.listActive(userId);
    await this.deps.sessions.revokeAllForUser(userId, 'admin');
    await this.deps.staffAuth.dropAdminSessions(userId);
    return { revokedSessions: active.length };
  }

  async grantPremium(actorId: string, userId: string, input: { endsAt: Date; reason: string }) {
    const u = await this.load(userId);
    const grant = await this.deps.billing.grant(u._id.toHexString(), {
      endsAt: input.endsAt,
      reason: input.reason,
      grantedBy: actorId,
    });
    return {
      id: grant._id.toHexString(),
      startsAt: grant.startsAt.toISOString(),
      endsAt: grant.endsAt.toISOString(),
    };
  }

  /** Ends a grant now. The grant must belong to this user (no cross-account ids). */
  async revokePremium(userId: string, grantId: string) {
    const grant = await this.deps.grants
      .findOne({ _id: oid(grantId), userId: oid(userId) })
      .lean<GrantDoc>();
    if (!grant) throw errors.notFound();
    if (grant.revokedAt) throw errors.conflict('This grant was already revoked.');
    await this.deps.billing.revokeGrant(grantId);
    return { id: grantId, endsAt: grant.endsAt.toISOString() };
  }

  async scheduleDeletion(actorId: string, userId: string, ipHash?: string) {
    const u = await this.load(userId);
    this.assertCanActOn(actorId, u);
    return this.deps.privacy.scheduleOnBehalf(u._id.toHexString(), { channel: 'web', ipHash });
  }
}
