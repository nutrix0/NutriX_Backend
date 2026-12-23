import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { validateRequest } from '../../core/http/validate.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { requirePermission, type AuthGuard } from '../auth/auth.middleware.js';
import { PasswordSchema } from '../auth/password.js';
import { DateOnly, DeviceSchema, EmailSchema } from '../auth/auth.schemas.js';
import {
  BILLING_PROVIDERS,
  PAYMENT_STATUSES,
  SUBSCRIPTION_STATUSES,
} from '../billing/billing.models.js';
import { PLAN_IDS } from '../billing/billing.plans.js';
import { ROLES, type Permission } from '../users/roles.js';
import { CAMPAIGN_STATUSES, TICKET_CATEGORIES, TICKET_STATUSES } from './admin.models.js';
import { ANALYTICS_METRICS, type AnalyticsMetric } from './analytics.service.js';
import type { AdminServices } from './admin.container.js';
import type { AuditInput } from './audit.service.js';
import { campaignView } from './campaign.service.js';
import { adminOf } from './staff-auth.service.js';
import { STAFF_ROLES } from './staff.service.js';

// ----- Shared schemas ----------------------------------------------------------------------------

const ObjectId = z.string().regex(/^[a-f0-9]{24}$/i, 'must be an id');
const IdParams = z.object({ id: ObjectId });
const Reason = z.string().trim().min(3).max(500).describe('Why (kept in the audit log)');
const Limit = z.coerce.number().int().min(1).max(100).default(25);
const Cursor = z.string().max(500).optional();
const Instant = z.iso.datetime({ offset: true });
const Code = z.string().regex(/^\d{6}$/, 'must be 6 digits');
const SecondFactor = z
  .object({
    code: Code.optional(),
    recoveryCode: z.string().trim().min(8).max(20).optional(),
  })
  .refine((v) => Boolean(v.code) !== Boolean(v.recoveryCode), 'give either code or recoveryCode');
const Page = <T extends z.ZodType>(item: T, id: string) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() }).meta({ id });
const Ok = z.object({ ok: z.literal(true) }).meta({ id: 'AdminOk' });
const AnyJson = z.unknown();

const MfaChallenge = z
  .object({
    mfaRequired: z.literal(true),
    mfaToken: z.string().describe('Short-lived (10 min); send to /v1/auth/mfa/*'),
    expiresAt: Instant,
    enrolmentRequired: z.boolean().describe('true: call /v1/auth/mfa/enrol first'),
    passwordChangeRequired: z.boolean().describe('true: call /v1/auth/mfa/password first'),
  })
  .meta({ id: 'MfaChallenge' });

const StaffMe = z
  .object({
    id: z.string(),
    email: z.string(),
    role: z.enum(ROLES),
    permissions: z.array(z.string()),
    idleTimeoutSec: z.number().int(),
    sessionExpiresAt: Instant,
    lastActivityAt: Instant,
  })
  .meta({ id: 'StaffSession' });

const StaffTokens = z
  .object({
    tokenType: z.literal('Bearer'),
    accessToken: z.string(),
    accessTokenExpiresAt: Instant,
    refreshToken: z
      .string()
      .describe('Refresh with POST /v1/auth/refresh; the admin session ends after 8 h'),
    refreshTokenExpiresAt: Instant,
    staff: StaffMe,
    recoveryCodes: z
      .array(z.string())
      .nullable()
      .describe('Shown once, on first enrolment: 10 single-use codes'),
    recoveryCodesRemaining: z.number().int(),
  })
  .meta({ id: 'StaffTokens' });

const AdminUserListItem = z
  .object({
    id: z.string(),
    email: z.string().describe('Masked (ab•••@g•••.com)'),
    role: z.enum(ROLES),
    status: z.enum(['active', 'suspended', 'pending_deletion']),
    tier: z.enum(['free', 'premium']),
    locale: z.enum(['en', 'hi']),
    createdAt: Instant,
    lastActiveAt: Instant.nullable(),
  })
  .meta({ id: 'AdminUserListItem' });

const AdminUserDetail = AdminUserListItem.extend({
  displayName: z.string().nullable().describe('Masked'),
  timezone: z.string(),
  emailVerified: z.boolean(),
  signInMethods: z.array(z.string()),
  lastLoginAt: Instant.nullable(),
  onboarding: z.object({
    completed: z.boolean(),
    completedSteps: z.array(z.string()),
    nextStep: z.string().nullable(),
  }),
  entitlement: z.object({
    tier: z.enum(['free', 'premium']),
    source: z.string().nullable(),
    status: z.string().nullable(),
    planId: z.string().nullable(),
    currentPeriodEnd: Instant.nullable(),
    cancelAtPeriodEnd: z.boolean(),
  }),
  grants: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
      grantedBy: z.string(),
      startsAt: Instant,
      endsAt: Instant,
      revokedAt: Instant.nullable(),
    }),
  ),
  sessions: z.array(
    z.object({ id: z.string(), platform: z.string(), createdAt: Instant, lastUsedAt: Instant }),
  ),
  consents: z.array(
    z.object({
      purpose: z.string(),
      granted: z.boolean(),
      noticeVersion: z.string().nullable(),
      updatedAt: Instant.nullable(),
    }),
  ),
  deletionScheduledFor: Instant.nullable(),
  activity: z.record(z.string(), z.number().int()).describe('Counts only, never contents'),
}).meta({ id: 'AdminUserDetail' });

const RevealedPii = z
  .object({
    id: z.string(),
    email: z.string(),
    phone: z.string().nullable(),
    displayName: z.string().nullable(),
    dob: z.string(),
  })
  .meta({ id: 'AdminRevealedPii' });

const SubscriptionAdmin = z
  .object({
    id: z.string(),
    userId: z.string().nullable(),
    provider: z.enum(BILLING_PROVIDERS),
    externalId: z.string(),
    planId: z.enum(PLAN_IDS),
    status: z.enum(SUBSCRIPTION_STATUSES),
    providerStatus: z.string(),
    currentPeriodStart: Instant.nullable(),
    currentPeriodEnd: Instant.nullable(),
    cancelAtPeriodEnd: z.boolean(),
    autoRenewing: z.boolean(),
    graceUntil: Instant.nullable(),
    startedAt: Instant.nullable(),
    endedAt: Instant.nullable(),
    testPurchase: z.boolean(),
    lastSyncedAt: Instant,
    createdAt: Instant,
  })
  .meta({ id: 'AdminSubscription' });

const PaymentAdmin = z
  .object({
    id: z.string(),
    userId: z.string().nullable(),
    provider: z.enum(BILLING_PROVIDERS),
    externalId: z.string(),
    subscriptionId: z.string().nullable(),
    planId: z.enum(PLAN_IDS),
    amountPaise: z.number().int(),
    refundedPaise: z.number().int(),
    refundablePaise: z.number().int().describe('0 for Play (refund in Play Console)'),
    currency: z.string(),
    status: z.enum(PAYMENT_STATUSES),
    method: z.string().nullable(),
    failureReason: z.string().nullable(),
    paidAt: Instant,
    receiptNumber: z.string().nullable(),
  })
  .meta({ id: 'AdminPayment' });

const SubscriptionAdminDetail = SubscriptionAdmin.extend({
  payments: z.array(PaymentAdmin),
  events: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      state: z.string(),
      error: z.string().nullable(),
      receivedAt: Instant,
      processedAt: Instant.nullable(),
    }),
  ),
}).meta({ id: 'AdminSubscriptionDetail' });

const AuditEntry = z
  .object({
    seq: z.number().int(),
    at: Instant,
    actorId: z.string().nullable(),
    actorRole: z.string(),
    action: z.string(),
    targetType: z.string(),
    targetId: z.string().nullable(),
    reason: z.string().nullable(),
    requestId: z.string().nullable(),
    changes: AnyJson.describe('{ before, after } with personal data redacted'),
    hash: z.string(),
  })
  .meta({ id: 'AuditEntry' });

const ConfigItem = z
  .object({
    key: z.string(),
    group: z.enum(['app', 'features', 'ads', 'billing', 'ai']),
    description: z.string(),
    value: AnyJson,
    defaultValue: AnyJson,
    isDefault: z.boolean(),
    version: z.number().int(),
    updatedAt: Instant.nullable(),
    updatedBy: z.string().nullable(),
    schema: AnyJson.describe('JSON Schema of the value'),
  })
  .meta({ id: 'ConfigItem' });

const LocalizedText = z.object({
  en: z.string().trim().min(1).max(400),
  hi: z.string().trim().min(1).max(400).nullable().optional(),
});
const Segment = z
  .object({
    tiers: z
      .array(z.enum(['free', 'premium']))
      .max(2)
      .default([]),
    locales: z
      .array(z.enum(['en', 'hi']))
      .max(2)
      .default([]),
    inactiveDays: z.number().int().min(1).max(365).nullable().default(null),
    onboardingIncomplete: z.boolean().default(false),
  })
  .meta({ id: 'CampaignSegment' });
const CampaignBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    title: LocalizedText,
    body: LocalizedText,
    link: z
      .string()
      .regex(/^\/[A-Za-z0-9/_\-?=&.]*$/, 'an in-app path such as /progress')
      .max(300)
      .nullable()
      .optional(),
    promotional: z.boolean().default(false),
    push: z.boolean().default(false),
    segment: Segment,
  })
  .meta({ id: 'CampaignInput' });
const CampaignOut = z
  .object({
    id: z.string(),
    name: z.string(),
    title: z.object({ en: z.string(), hi: z.string().nullable() }),
    body: z.object({ en: z.string(), hi: z.string().nullable() }),
    link: z.string().nullable(),
    promotional: z.boolean(),
    push: z.boolean(),
    segment: AnyJson,
    status: z.enum(CAMPAIGN_STATUSES),
    scheduledFor: Instant.nullable(),
    startedAt: Instant.nullable(),
    finishedAt: Instant.nullable(),
    counts: z.object({
      targeted: z.number().int(),
      inbox: z.number().int(),
      push: z.number().int(),
      skipped: z.number().int(),
    }),
    createdBy: z.string(),
    error: z.string().nullable(),
    createdAt: Instant,
    updatedAt: Instant,
  })
  .meta({ id: 'Campaign' });

const TicketStaff = z
  .object({
    id: z.string(),
    number: z.number().int(),
    userId: z.string(),
    subject: z.string(),
    category: z.enum(TICKET_CATEGORIES),
    status: z.enum(TICKET_STATUSES),
    assigneeId: z.string().nullable(),
    lastAuthor: z.enum(['user', 'staff']),
    lastMessageAt: Instant,
    messageCount: z.number().int(),
    createdAt: Instant,
    messages: z
      .array(
        z.object({
          id: z.string(),
          author: z.enum(['user', 'staff']),
          staffId: z.string().nullable(),
          body: z.string(),
          internal: z.boolean(),
          at: Instant,
        }),
      )
      .optional(),
  })
  .meta({ id: 'AdminTicket' });

const StaffMember = z
  .object({
    id: z.string(),
    email: z.string(),
    role: z.enum(ROLES),
    status: z.string(),
    permissions: z.array(z.string()),
    lastLoginAt: Instant.nullable(),
    createdAt: Instant,
  })
  .meta({ id: 'StaffMember' });

// ----- Route table -------------------------------------------------------------------------------

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface AuditSpec {
  action: string;
  targetType: string;
  targetId?: string | null | undefined;
  reason?: string | null | undefined;
  before?: unknown;
  after?: unknown;
}

interface HandlerCtx {
  req: Request;
  body: unknown;
  query: unknown;
  params: unknown;
}

type Parsed<T> = T extends z.ZodType ? z.output<T> : Record<string, never>;

/** A route with its handler typed by its own schemas. */
interface RouteSpec<
  B extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  P extends z.ZodType | undefined,
> extends Omit<AdminRouteDef, 'body' | 'query' | 'params' | 'handler'> {
  body?: B;
  query?: Q;
  params?: P;
  handler: (ctx: {
    req: Request;
    body: Parsed<B>;
    query: Parsed<Q>;
    params: Parsed<P>;
  }) => Promise<{ body?: unknown; audit?: AuditSpec }>;
}

function route<
  B extends z.ZodType | undefined = undefined,
  Q extends z.ZodType | undefined = undefined,
  P extends z.ZodType | undefined = undefined,
>(spec: RouteSpec<B, Q, P>): AdminRouteDef {
  return spec as unknown as AdminRouteDef;
}

export interface AdminRouteDef {
  method: Method;
  /** Express path under /v1, e.g. /admin/users/:id */
  path: string;
  /** null: any signed-in staff member (own session actions). */
  permission: Permission | null;
  /** Needs a fresh authenticator code (POST /v1/admin/step-up) within 5 minutes. */
  stepUp?: boolean;
  summary: string;
  description?: string;
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
  response: z.ZodType | null;
  status?: number;
  tag: string;
  handler: (ctx: HandlerCtx) => Promise<{ body?: unknown; audit?: AuditSpec }>;
}

/** Writes must audit: enforced when the route runs. */
const isWrite = (m: Method) => m !== 'get';

export function adminRoutes(a: AdminServices): AdminRouteDef[] {
  const actor = (req: Request) => adminOf(req);
  return [
    // ----- Own session ----------------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/me',
      permission: null,
      tag: 'Admin: session',
      summary: 'Who am I, my permissions and session limits',
      response: StaffMe.extend({
        stepUpValidUntil: Instant.nullable(),
        recoveryCodesRemaining: z.number().int(),
      }).meta({ id: 'StaffMe' }),
      handler: async ({ req }) => ({ body: await a.staffAuth.me(actor(req)) }),
    }),
    route({
      method: 'post',
      path: '/admin/step-up',
      permission: null,
      tag: 'Admin: session',
      summary: 'Confirm with an authenticator code; sensitive actions work for 5 minutes',
      body: SecondFactor,
      response: z.object({ stepUpValidUntil: Instant }).meta({ id: 'StepUp' }),
      handler: async ({ req, body }) => ({
        body: await a.staffAuth.stepUp(actor(req), body),
        audit: { action: 'staff.step_up', targetType: 'staff', targetId: actor(req).userId },
      }),
    }),
    route({
      method: 'post',
      path: '/admin/recovery-codes',
      permission: null,
      stepUp: true,
      tag: 'Admin: session',
      summary: 'Replace my 10 recovery codes (old ones stop working)',
      response: z.object({ recoveryCodes: z.array(z.string()) }).meta({ id: 'RecoveryCodes' }),
      handler: async ({ req }) => ({
        body: await a.staffAuth.regenerateRecoveryCodes(actor(req)),
        audit: { action: 'staff.recovery_codes', targetType: 'staff', targetId: actor(req).userId },
      }),
    }),
    route({
      method: 'post',
      path: '/admin/logout',
      permission: null,
      tag: 'Admin: session',
      summary: 'End this admin session',
      response: null,
      status: 204,
      handler: async ({ req }) => {
        await a.staffAuth.logout(actor(req));
        return {
          audit: { action: 'staff.logout', targetType: 'staff', targetId: actor(req).userId },
        };
      },
    }),

    // ----- Users ------------------------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/users',
      permission: 'users:read',
      tag: 'Admin: users',
      summary: 'Find users (exact email or id) and filter',
      query: z.object({
        q: z.string().trim().max(254).optional().describe('Exact email or user id'),
        role: z.enum(ROLES).optional(),
        status: z.enum(['active', 'suspended', 'pending_deletion']).optional(),
        tier: z.enum(['free', 'premium']).optional(),
        createdFrom: z.coerce.date().optional(),
        createdTo: z.coerce.date().optional(),
        cursor: Cursor,
        limit: Limit,
      }),
      response: Page(AdminUserListItem, 'AdminUserPage'),
      handler: async ({ query }) => ({ body: await a.users.search(query) }),
    }),
    route({
      method: 'get',
      path: '/admin/users/:id',
      permission: 'users:read',
      tag: 'Admin: users',
      summary: 'Account summary (no health data; email and name masked)',
      params: IdParams,
      response: AdminUserDetail,
      handler: async ({ params }) => ({ body: await a.users.detail(params.id) }),
    }),
    route({
      method: 'post',
      path: '/admin/users/:id/reveal',
      permission: 'users:pii:read',
      stepUp: true,
      tag: 'Admin: users',
      summary: 'Show the unmasked email, name and date of birth (audited)',
      params: IdParams,
      body: z.object({ reason: Reason }),
      response: RevealedPii,
      handler: async ({ params, body }) => ({
        body: await a.users.reveal(params.id),
        audit: {
          action: 'user.pii_revealed',
          targetType: 'user',
          targetId: params.id,
          reason: body.reason,
        },
      }),
    }),
    route({
      method: 'post',
      path: '/admin/users/:id/suspend',
      permission: 'users:write',
      tag: 'Admin: users',
      summary: 'Suspend: signs out everywhere and blocks sign-in',
      params: IdParams,
      body: z.object({ reason: Reason }),
      response: Ok,
      handler: async ({ req, params, body }) => {
        const r = await a.users.suspend(actor(req).userId, params.id);
        return {
          body: { ok: true },
          audit: {
            action: 'user.suspended',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            before: { status: r.before },
            after: { status: r.after },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/users/:id/unsuspend',
      permission: 'users:write',
      tag: 'Admin: users',
      summary: 'Lift a suspension',
      params: IdParams,
      body: z.object({ reason: Reason }),
      response: Ok,
      handler: async ({ params, body }) => {
        const r = await a.users.unsuspend(params.id);
        return {
          body: { ok: true },
          audit: {
            action: 'user.unsuspended',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            before: { status: r.before },
            after: { status: r.after },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/users/:id/logout',
      permission: 'users:write',
      tag: 'Admin: users',
      summary: 'Sign the user out on every device',
      params: IdParams,
      body: z.object({ reason: Reason }),
      response: z.object({ revokedSessions: z.number().int() }).meta({ id: 'ForceLogout' }),
      handler: async ({ req, params, body }) => {
        const r = await a.users.forceLogout(actor(req).userId, params.id);
        return {
          body: r,
          audit: {
            action: 'user.force_logout',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            after: r,
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/users/:id/premium',
      permission: 'users:write',
      tag: 'Admin: users',
      summary: 'Give Premium until a date (source: grant)',
      params: IdParams,
      body: z.object({ endsAt: Instant, reason: Reason }),
      response: z
        .object({ id: z.string(), startsAt: Instant, endsAt: Instant })
        .meta({ id: 'PremiumGrant' }),
      status: 201,
      handler: async ({ req, params, body }) => {
        const r = await a.users.grantPremium(actor(req).userId, params.id, {
          endsAt: new Date(body.endsAt),
          reason: body.reason,
        });
        return {
          body: r,
          audit: {
            action: 'user.premium_granted',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            after: r,
          },
        };
      },
    }),
    route({
      method: 'delete',
      path: '/admin/users/:id/premium/:grantId',
      permission: 'users:write',
      tag: 'Admin: users',
      summary: 'End a Premium grant now',
      params: z.object({ id: ObjectId, grantId: ObjectId }),
      body: z.object({ reason: Reason }),
      response: null,
      status: 204,
      handler: async ({ params, body }) => {
        const r = await a.users.revokePremium(params.id, params.grantId);
        return {
          audit: {
            action: 'user.premium_revoked',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            before: r,
          },
        };
      },
    }),
    route({
      method: 'put',
      path: '/admin/users/:id/role',
      permission: 'roles:write',
      stepUp: true,
      tag: 'Admin: users',
      summary: 'Change a role (super admin only; never the last super admin)',
      params: IdParams,
      body: z.object({ role: z.enum(ROLES), reason: Reason }),
      response: z
        .object({ before: z.enum(ROLES), after: z.enum(ROLES) })
        .meta({ id: 'RoleChange' }),
      handler: async ({ req, params, body }) => {
        const r = await a.staff.changeRole(actor(req).userId, params.id, body.role);
        return {
          body: r,
          audit: {
            action: 'user.role_changed',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            before: { role: r.before },
            after: { role: r.after },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/users/:id/deletion',
      permission: 'users:write',
      stepUp: true,
      tag: 'Admin: users',
      summary: "Schedule the account's deletion on the user's behalf (30-day grace, user emailed)",
      params: IdParams,
      body: z.object({ reason: Reason }),
      response: z
        .object({ status: z.string(), scheduledFor: Instant.nullable() })
        .loose()
        .meta({ id: 'AdminDeletion' }),
      handler: async ({ req, params, body }) => {
        const r = await a.users.scheduleDeletion(actor(req).userId, params.id, actor(req).ipHash);
        return {
          body: r,
          audit: {
            action: 'user.deletion_scheduled',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            after: r,
          },
        };
      },
    }),

    // ----- Subscriptions and payments ----------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/subscriptions',
      permission: 'subscriptions:read',
      tag: 'Admin: billing',
      summary: 'Subscriptions (Razorpay and Google Play)',
      query: z.object({
        provider: z.enum(BILLING_PROVIDERS).optional(),
        status: z.enum(SUBSCRIPTION_STATUSES).optional(),
        planId: z.enum(PLAN_IDS).optional(),
        userId: ObjectId.optional(),
        cursor: Cursor,
        limit: Limit,
      }),
      response: Page(SubscriptionAdmin, 'AdminSubscriptionPage'),
      handler: async ({ query }) => ({ body: await a.billingAdmin.listSubscriptions(query) }),
    }),
    route({
      method: 'get',
      path: '/admin/subscriptions/:id',
      permission: 'subscriptions:read',
      tag: 'Admin: billing',
      summary: 'One subscription with its payments and store events',
      params: IdParams,
      response: SubscriptionAdminDetail,
      handler: async ({ params }) => ({ body: await a.billingAdmin.subscription(params.id) }),
    }),
    route({
      method: 'post',
      path: '/admin/subscriptions/:id/reconcile',
      permission: 'subscriptions:refund',
      tag: 'Admin: billing',
      summary: 'Re-fetch this subscription from its store now',
      params: IdParams,
      body: z.object({ reason: Reason.optional() }),
      response: SubscriptionAdmin,
      handler: async ({ params, body }) => {
        const before = await a.billingAdmin.subscription(params.id);
        const s = await a.billing.resync(params.id);
        const after = s ? await a.billingAdmin.subscription(params.id) : before;
        return {
          body: after,
          audit: {
            action: 'subscription.reconciled',
            targetType: 'subscription',
            targetId: params.id,
            reason: body.reason ?? null,
            before: { status: before.status, currentPeriodEnd: before.currentPeriodEnd },
            after: { status: after.status, currentPeriodEnd: after.currentPeriodEnd },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/billing/reconcile',
      permission: 'subscriptions:refund',
      tag: 'Admin: billing',
      summary: 'Reconcile every stale subscription now (normally hourly)',
      body: z.object({ reason: Reason.optional() }),
      response: z
        .object({ checked: z.number().int(), failed: z.number().int() })
        .meta({ id: 'ReconcileResult' }),
      handler: async ({ body }) => {
        const r = await a.billing.reconcile();
        return {
          body: r,
          audit: {
            action: 'billing.reconciled',
            targetType: 'billing',
            reason: body.reason ?? null,
            after: r,
          },
        };
      },
    }),
    route({
      method: 'get',
      path: '/admin/payments',
      permission: 'subscriptions:read',
      tag: 'Admin: billing',
      summary: 'Payments',
      query: z.object({
        provider: z.enum(BILLING_PROVIDERS).optional(),
        status: z.enum(PAYMENT_STATUSES).optional(),
        userId: ObjectId.optional(),
        from: z.coerce.date().optional(),
        to: z.coerce.date().optional(),
        cursor: Cursor,
        limit: Limit,
      }),
      response: Page(PaymentAdmin, 'AdminPaymentPage'),
      handler: async ({ query }) => ({ body: await a.billingAdmin.listPayments(query) }),
    }),
    route({
      method: 'get',
      path: '/admin/payments/:id',
      permission: 'subscriptions:read',
      tag: 'Admin: billing',
      summary: 'One payment',
      params: IdParams,
      response: PaymentAdmin,
      handler: async ({ params }) => ({ body: await a.billingAdmin.payment(params.id) }),
    }),
    route({
      method: 'post',
      path: '/admin/payments/:id/refund',
      permission: 'subscriptions:refund',
      stepUp: true,
      tag: 'Admin: billing',
      summary: 'Refund a web (Razorpay) payment in full or in part',
      description:
        'Google Play refunds are made in Play Console. Omit amountPaise for a full refund.',
      params: IdParams,
      body: z.object({ amountPaise: z.number().int().min(100).optional(), reason: Reason }),
      response: PaymentAdmin,
      handler: async ({ req, params, body }) => {
        const before = await a.billingAdmin.payment(params.id);
        await a.billing.refund(params.id, {
          ...(body.amountPaise ? { amountPaise: body.amountPaise } : {}),
          reason: body.reason,
          actor: actor(req).userId,
        });
        const after = await a.billingAdmin.payment(params.id);
        return {
          body: after,
          audit: {
            action: 'payment.refunded',
            targetType: 'payment',
            targetId: params.id,
            reason: body.reason,
            before: { refundedPaise: before.refundedPaise, status: before.status },
            after: {
              refundedPaise: after.refundedPaise,
              status: after.status,
              requestedPaise: body.amountPaise ?? null,
            },
          },
        };
      },
    }),

    // ----- AI ---------------------------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/ai/usage',
      permission: 'ai:costs:read',
      tag: 'Admin: AI',
      summary: 'AI calls and cost per day, feature and model; top users as pseudonyms',
      query: z.object({ from: z.coerce.date(), to: z.coerce.date() }),
      response: z
        .object({
          from: Instant,
          to: Instant,
          totals: z.object({ calls: z.number(), costMicroUsd: z.number(), users: z.number() }),
          byDay: z.array(
            z.object({
              day: z.string(),
              calls: z.number(),
              okCalls: z.number(),
              costMicroUsd: z.number(),
            }),
          ),
          byFeatureModel: z.array(
            z.object({
              feature: z.string(),
              model: z.string(),
              calls: z.number(),
              costMicroUsd: z.number(),
              inputTokens: z.number(),
              outputTokens: z.number(),
              cacheReadTokens: z.number(),
            }),
          ),
          topUsers: z.array(
            z.object({ user: z.string(), calls: z.number(), costMicroUsd: z.number() }),
          ),
          status: z
            .object({
              configured: z.boolean().describe('false: no API key on the server (AI is off)'),
              killSwitch: z.boolean(),
              unavailableReason: z.string().nullable(),
              dailyBudgetUsd: z.number(),
              spentTodayUsd: z.number(),
              routing: z.object({ default: z.string(), escalation: z.string() }),
            })
            .meta({ id: 'AdminAiStatus' }),
        })
        .meta({ id: 'AiUsageReport' }),
      handler: async ({ query }) => ({
        body: await a.ai.usage(query.from, query.to),
      }),
    }),

    // ----- System config and feature flags --------------------------------------------------
    route({
      method: 'get',
      path: '/admin/config',
      permission: 'config:write',
      tag: 'Admin: settings',
      summary: 'Every runtime setting with its current value, default and JSON schema',
      response: z.object({ items: z.array(ConfigItem) }).meta({ id: 'ConfigList' }),
      handler: async () => ({ body: await a.config.list() }),
    }),
    route({
      method: 'get',
      path: '/admin/config/:key',
      permission: 'config:write',
      tag: 'Admin: settings',
      summary: 'One setting',
      params: z.object({ key: z.string().max(120) }),
      response: ConfigItem,
      handler: async ({ params }) => ({ body: await a.config.getOne(params.key) }),
    }),
    route({
      method: 'put',
      path: '/admin/config/:key',
      permission: 'config:write',
      stepUp: true,
      tag: 'Admin: settings',
      summary: 'Change a setting (validated; stored as a new version)',
      params: z.object({ key: z.string().max(120) }),
      body: z.object({
        value: AnyJson,
        expectedVersion: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Refuse if someone changed it meanwhile'),
        reason: Reason,
      }),
      response: ConfigItem,
      handler: async ({ req, params, body }) => {
        const r = await a.config.set(
          params.key,
          body.value,
          { id: actor(req).userId, reason: body.reason },
          body.expectedVersion,
        );
        return {
          body: r.item,
          audit: {
            action: 'config.updated',
            targetType: 'config',
            targetId: params.key,
            reason: body.reason,
            before: r.before,
            after: r.after,
          },
        };
      },
    }),
    route({
      method: 'get',
      path: '/admin/config/:key/history',
      permission: 'config:write',
      tag: 'Admin: settings',
      summary: 'Earlier versions of a setting',
      params: z.object({ key: z.string().max(120) }),
      response: z
        .object({
          items: z.array(
            z.object({
              version: z.number().int(),
              value: AnyJson,
              updatedBy: z.string(),
              reason: z.string().nullable(),
              at: Instant,
            }),
          ),
        })
        .meta({ id: 'ConfigHistory' }),
      handler: async ({ params }) => ({ body: await a.config.history(params.key) }),
    }),
    route({
      method: 'post',
      path: '/admin/config/:key/rollback',
      permission: 'config:write',
      stepUp: true,
      tag: 'Admin: settings',
      summary: "Restore an earlier version's value (as a new version)",
      params: z.object({ key: z.string().max(120) }),
      body: z.object({ version: z.number().int().min(1), reason: Reason }),
      response: ConfigItem,
      handler: async ({ req, params, body }) => {
        const r = await a.config.rollback(params.key, body.version, {
          id: actor(req).userId,
          reason: body.reason,
        });
        return {
          body: r.item,
          audit: {
            action: 'config.rolled_back',
            targetType: 'config',
            targetId: params.key,
            reason: body.reason,
            before: r.before,
            after: { value: r.after, toVersion: body.version },
          },
        };
      },
    }),

    // ----- Notification campaigns ------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/campaigns',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'Notification campaigns, newest first',
      query: z.object({ cursor: Cursor, limit: Limit }),
      response: Page(CampaignOut, 'CampaignPage'),
      handler: async ({ query }) => ({ body: await a.campaigns.list(query) }),
    }),
    route({
      method: 'post',
      path: '/admin/campaigns',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'Create a draft campaign (en required, hi optional)',
      body: CampaignBody,
      response: CampaignOut,
      status: 201,
      handler: async ({ req, body }) => {
        const c = await a.campaigns.create(actor(req).userId, body);
        return {
          body: c,
          audit: {
            action: 'campaign.created',
            targetType: 'campaign',
            targetId: c.id,
            after: body,
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/campaigns/dry-run',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'How many people a segment reaches now (and how many would get a push)',
      body: CampaignBody.pick({ segment: true, promotional: true, push: true }),
      response: z
        .object({ targeted: z.number().int(), pushEligible: z.number().int() })
        .meta({ id: 'CampaignDryRun' }),
      handler: async ({ body }) => {
        const r = await a.campaigns.dryRun(body);
        return {
          body: r,
          audit: {
            action: 'campaign.dry_run',
            targetType: 'campaign',
            after: { segment: body.segment, ...r },
          },
        };
      },
    }),
    route({
      method: 'get',
      path: '/admin/campaigns/:id',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'One campaign with delivery counts',
      params: IdParams,
      response: CampaignOut,
      handler: async ({ params }) => ({ body: campaignView(await a.campaigns.get(params.id)) }),
    }),
    route({
      method: 'patch',
      path: '/admin/campaigns/:id',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'Edit a draft',
      params: IdParams,
      body: CampaignBody.partial(),
      response: CampaignOut,
      handler: async ({ params, body }) => {
        const c = await a.campaigns.update(params.id, body);
        return {
          body: c,
          audit: {
            action: 'campaign.updated',
            targetType: 'campaign',
            targetId: params.id,
            after: body,
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/campaigns/:id/schedule',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'Send now, or at a time (checked every 5 minutes)',
      params: IdParams,
      body: z.object({ scheduledFor: Instant.nullable().default(null) }),
      response: CampaignOut,
      handler: async ({ params, body }) => {
        const c = await a.campaigns.schedule(
          params.id,
          body.scheduledFor ? new Date(body.scheduledFor) : null,
        );
        return {
          body: c,
          audit: {
            action: 'campaign.scheduled',
            targetType: 'campaign',
            targetId: params.id,
            after: { scheduledFor: c.scheduledFor },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/campaigns/:id/cancel',
      permission: 'users:write',
      tag: 'Admin: campaigns',
      summary: 'Cancel (stops a send between batches)',
      params: IdParams,
      response: CampaignOut,
      handler: async ({ params }) => {
        const c = await a.campaigns.cancel(params.id);
        return {
          body: c,
          audit: {
            action: 'campaign.cancelled',
            targetType: 'campaign',
            targetId: params.id,
            after: { counts: c.counts },
          },
        };
      },
    }),

    // ----- Support and feedback ---------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/support/tickets',
      permission: 'support:tickets',
      tag: 'Admin: support',
      summary: 'Ticket queue (most recent activity first)',
      query: z.object({
        status: z.enum(TICKET_STATUSES).optional(),
        category: z.enum(TICKET_CATEGORIES).optional(),
        assigneeId: ObjectId.optional(),
        unassigned: z.stringbool().optional(),
        userId: ObjectId.optional(),
        cursor: Cursor,
        limit: Limit,
      }),
      response: z
        .object({
          items: z.array(TicketStaff),
          nextCursor: z.string().nullable(),
          countsByStatus: z.record(z.string(), z.number().int()),
        })
        .meta({ id: 'AdminTicketPage' }),
      handler: async ({ query }) => ({ body: await a.support.queue(query) }),
    }),
    route({
      method: 'get',
      path: '/admin/support/tickets/:id',
      permission: 'support:tickets',
      tag: 'Admin: support',
      summary: 'One ticket with every message and internal note',
      params: IdParams,
      response: TicketStaff,
      handler: async ({ params }) => ({ body: await a.support.getForStaff(params.id) }),
    }),
    route({
      method: 'post',
      path: '/admin/support/tickets/:id/assign',
      permission: 'support:tickets',
      tag: 'Admin: support',
      summary: 'Assign to a staff member (or null to unassign)',
      params: IdParams,
      body: z.object({ assigneeId: ObjectId.nullable() }),
      response: TicketStaff,
      handler: async ({ params, body }) => {
        const r = await a.support.assign(params.id, body.assigneeId);
        return {
          body: r.ticket,
          audit: {
            action: 'ticket.assigned',
            targetType: 'ticket',
            targetId: params.id,
            before: { assigneeId: r.before },
            after: { assigneeId: body.assigneeId },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/support/tickets/:id/messages',
      permission: 'support:tickets',
      tag: 'Admin: support',
      summary: 'Reply (emails the user and adds an inbox item) or add an internal note',
      params: IdParams,
      body: z.object({
        body: z.string().trim().min(1).max(5_000),
        internal: z.boolean().default(false),
        status: z.enum(TICKET_STATUSES).optional().describe('Default after a reply: pending_user'),
      }),
      response: TicketStaff,
      status: 201,
      handler: async ({ req, params, body }) => {
        const t = await a.support.replyAsStaff(params.id, actor(req).userId, body);
        return {
          body: t,
          audit: {
            action: body.internal ? 'ticket.note_added' : 'ticket.replied',
            targetType: 'ticket',
            targetId: params.id,
            after: { status: t.status, length: body.body.length },
          },
        };
      },
    }),
    route({
      method: 'post',
      path: '/admin/support/tickets/:id/status',
      permission: 'support:tickets',
      tag: 'Admin: support',
      summary: 'Change the status',
      params: IdParams,
      body: z.object({ status: z.enum(TICKET_STATUSES) }),
      response: TicketStaff,
      handler: async ({ params, body }) => {
        const r = await a.support.setStatus(params.id, body.status);
        return {
          body: r.ticket,
          audit: {
            action: 'ticket.status_changed',
            targetType: 'ticket',
            targetId: params.id,
            before: { status: r.before },
            after: { status: body.status },
          },
        };
      },
    }),
    route({
      method: 'get',
      path: '/admin/feedback',
      permission: 'support:tickets',
      tag: 'Admin: support',
      summary: 'In-app feedback, newest first, with the 30-day average rating',
      query: z.object({
        rating: z.coerce.number().int().min(1).max(5).optional(),
        screen: z.string().max(60).optional(),
        cursor: Cursor,
        limit: Limit,
      }),
      response: z
        .object({
          items: z.array(
            z.object({
              id: z.string(),
              userId: z.string(),
              rating: z.number().int(),
              message: z.string().nullable(),
              screen: z.string().nullable(),
              appVersion: z.string().nullable(),
              platform: z.string().nullable(),
              createdAt: Instant,
            }),
          ),
          nextCursor: z.string().nullable(),
          last30Days: z.object({ count: z.number().int(), averageRating: z.number().nullable() }),
        })
        .meta({ id: 'AdminFeedbackPage' }),
      handler: async ({ query }) => ({ body: await a.support.listFeedback(query) }),
    }),

    // ----- Analytics --------------------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/analytics',
      permission: 'analytics:read',
      tag: 'Admin: analytics',
      summary: 'Daily aggregate metrics (India time), computed nightly',
      description: `Metrics: ${ANALYTICS_METRICS.join(', ')}. Money in paise; AI spend in micro-USD.`,
      query: z.object({
        from: DateOnly,
        to: DateOnly,
        metrics: z
          .string()
          .optional()
          .transform((v, ctx) => {
            if (!v) return undefined;
            const list = v
              .split(',')
              .map((m) => m.trim())
              .filter(Boolean);
            const bad = list.filter((m) => !(ANALYTICS_METRICS as readonly string[]).includes(m));
            if (bad.length)
              ctx.addIssue({ code: 'custom', message: `unknown metrics: ${bad.join(', ')}` });
            return list as AnalyticsMetric[];
          })
          .describe('Comma-separated; default all'),
      }),
      response: z
        .object({
          from: z.string(),
          to: z.string(),
          metrics: z.array(z.string()),
          series: z.array(
            z.object({
              day: z.string(),
              computedAt: Instant,
              values: z.record(z.string(), z.number().nullable()),
            }),
          ),
          missingDays: z.array(z.string()).describe('Days not rolled up yet (run the backfill)'),
          timezone: z.literal('Asia/Kolkata'),
        })
        .meta({ id: 'AnalyticsSeries' }),
      handler: async ({ query }) => ({
        body: await a.analytics.query(query.from, query.to, query.metrics),
      }),
    }),

    // ----- Audit log ----------------------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/audit',
      permission: 'audit:read',
      tag: 'Admin: audit',
      summary: 'The staff audit log, newest first',
      query: z.object({
        actorId: ObjectId.optional(),
        action: z.string().max(80).optional(),
        targetType: z.string().max(40).optional(),
        targetId: z.string().max(120).optional(),
        from: z.coerce.date().optional(),
        to: z.coerce.date().optional(),
        cursor: z.coerce.number().int().min(1).optional().describe('nextCursor from the last page'),
        limit: Limit,
      }),
      response: z
        .object({ items: z.array(AuditEntry), nextCursor: z.number().int().nullable() })
        .meta({ id: 'AuditPage' }),
      handler: async ({ query }) => {
        return { body: await a.audit.list(query) };
      },
    }),
    route({
      method: 'get',
      path: '/admin/audit/verify',
      permission: 'audit:read',
      tag: 'Admin: audit',
      summary: 'Recompute the hash chain; reports the first broken entry, if any',
      response: z
        .object({
          ok: z.boolean(),
          entries: z.number().int(),
          brokenAtSeq: z.number().int().nullable(),
          headHash: z.string(),
        })
        .meta({ id: 'AuditVerify' }),
      handler: async () => ({ body: await a.audit.verifyChain() }),
    }),

    // ----- Staff management ----------------------------------------------------------------------
    route({
      method: 'get',
      path: '/admin/staff',
      permission: 'roles:write',
      tag: 'Admin: staff',
      summary: 'Staff accounts and pending invitations',
      response: z
        .object({
          items: z.array(StaffMember),
          pendingInvites: z.array(
            z.object({
              id: z.string(),
              email: z.string(),
              role: z.enum(ROLES),
              expiresAt: Instant,
              createdAt: Instant,
            }),
          ),
        })
        .meta({ id: 'StaffList' }),
      handler: async () => ({ body: await a.staff.list() }),
    }),
    route({
      method: 'post',
      path: '/admin/staff/invites',
      permission: 'roles:write',
      stepUp: true,
      tag: 'Admin: staff',
      summary: 'Invite someone (emails a single-use set-password link, valid 72 h)',
      body: z.object({ email: EmailSchema, role: z.enum(STAFF_ROLES), reason: Reason }),
      response: z
        .object({
          id: z.string(),
          email: z.string(),
          role: z.enum(ROLES),
          expiresAt: Instant,
          accountExists: z.boolean(),
        })
        .meta({ id: 'StaffInvite' }),
      status: 201,
      handler: async ({ req, body }) => {
        const r = await a.staff.invite(actor(req).userId, body.email, body.role);
        return {
          body: r,
          audit: {
            action: 'staff.invited',
            targetType: 'invite',
            targetId: r.id,
            reason: body.reason,
            after: { role: r.role },
          },
        };
      },
    }),
    route({
      method: 'delete',
      path: '/admin/staff/invites/:id',
      permission: 'roles:write',
      tag: 'Admin: staff',
      summary: 'Withdraw a pending invitation',
      params: IdParams,
      response: null,
      status: 204,
      handler: async ({ params }) => {
        await a.staff.revokeInvite(params.id);
        return {
          audit: { action: 'staff.invite_revoked', targetType: 'invite', targetId: params.id },
        };
      },
    }),
    route({
      method: 'delete',
      path: '/admin/staff/:id',
      permission: 'roles:write',
      stepUp: true,
      tag: 'Admin: staff',
      summary: 'Remove staff access (role back to user; signs them out)',
      params: IdParams,
      body: z.object({ reason: Reason }),
      response: null,
      status: 204,
      handler: async ({ req, params, body }) => {
        const r = await a.staff.removeAccess(actor(req).userId, params.id);
        return {
          audit: {
            action: 'staff.removed',
            targetType: 'user',
            targetId: params.id,
            reason: body.reason,
            before: { role: r.before },
            after: { role: r.after },
          },
        };
      },
    }),
  ];
}

// ----- Staff sign-in (no admin session yet) ----------------------------------------------------

const AdminLoginBody = z.object({ email: EmailSchema, password: z.string().min(1).max(128) });
const MfaTokenBody = z.object({ mfaToken: z.string().min(10).max(2_000) });
const MfaVerifyBody = MfaTokenBody.and(SecondFactor).and(
  z.object({ device: DeviceSchema.optional() }),
);
const MfaPasswordBody = MfaTokenBody.extend({ newPassword: PasswordSchema });
const InviteAcceptBody = z.object({
  token: z.string().min(20).max(200),
  password: PasswordSchema,
  dob: DateOnly.optional().describe('Required when the invited email has no NutriX account yet'),
});

// ----- Router ------------------------------------------------------------------------------------

export interface AdminRouterDeps {
  services: AdminServices;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  hashIp: (req: Request) => string | undefined;
}

const toOpenApiPath = (p: string) => `/v1${p.replace(/:(\w+)/g, '{$1}')}`;

export function adminRouter(deps: AdminRouterDeps): Router {
  const a = deps.services;
  const router = Router();
  const loginLimit = deps.limiter('admin-login', { limit: 20, windowMs: 15 * 60_000 });
  const mfaLimit = deps.limiter('admin-mfa', { limit: 30, windowMs: 15 * 60_000 });
  const adminLimit = deps.limiter('admin-api', { limit: 600, windowMs: 60_000 });
  const ctxOf = (req: Request, device?: unknown) => ({
    device: device as never,
    userAgent: req.get('user-agent')?.slice(0, 300),
    ipHash: deps.hashIp(req),
  });
  const audit = async (req: Request, spec: Omit<AuditInput, 'requestId' | 'ipHash'>) =>
    a.audit.record({
      ...spec,
      requestId: typeof req.id === 'string' ? req.id : null,
      ipHash: deps.hashIp(req) ?? null,
    });

  router.post('/admin/auth/login', noStore, loginLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: AdminLoginBody });
    res.json(await a.staffAuth.login(body.email, body.password));
  });
  router.post('/auth/mfa/password', noStore, mfaLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: MfaPasswordBody });
    res.json(await a.staffAuth.setInitialPassword(body.mfaToken, body.newPassword));
  });
  router.post('/auth/mfa/enrol', noStore, mfaLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: MfaTokenBody });
    res.json(await a.staffAuth.beginEnrolment(body.mfaToken));
  });
  router.post('/auth/mfa/verify', noStore, mfaLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: MfaVerifyBody });
    const out = await a.staffAuth.verify(body.mfaToken, body, ctxOf(req, body.device));
    await audit(req, {
      actorId: out.staff.id,
      actorRole: out.staff.role,
      action: out.recoveryCodes ? 'staff.mfa_enrolled' : 'staff.signed_in',
      targetType: 'staff',
      targetId: out.staff.id,
    });
    res.json(out);
  });
  router.post('/admin/auth/invite/accept', noStore, loginLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: InviteAcceptBody });
    const r = await a.staff.acceptInvite(body.token, body);
    await audit(req, {
      actorId: r.userId,
      actorRole: r.role,
      action: 'staff.invite_accepted',
      targetType: 'staff',
      targetId: r.userId,
    });
    res.json({ email: r.email, role: r.role });
  });

  // Every route below: signed in, admin session with TOTP, permission, (step-up), audit.
  const guard = a.staffAuth.guard(deps.hashIp);
  const stepUp = a.staffAuth.requireStepUp();
  for (const def of adminRoutes(a)) {
    const chain: RequestHandler[] = [noStore, deps.requireAuth, guard, adminLimit];
    if (def.permission) chain.push(requirePermission(def.permission));
    if (def.stepUp) chain.push(stepUp);
    router[def.method](def.path, ...chain, async (req, res) => {
      const parsed = validateRequest(req, {
        ...(def.params ? { params: def.params } : {}),
        ...(def.query ? { query: def.query } : {}),
        ...(def.body ? { body: def.body } : {}),
      }) as { body?: unknown; query?: unknown; params?: unknown };
      const out = await def.handler({
        req,
        body: parsed.body ?? {},
        query: parsed.query ?? {},
        params: parsed.params ?? {},
      });
      if (isWrite(def.method)) {
        if (!out.audit)
          throw new Error(`admin write route ${def.method} ${def.path} did not audit`);
        const admin = adminOf(req);
        await a.audit.record({
          actorId: admin.userId,
          actorRole: admin.role,
          ...out.audit,
          requestId: admin.requestId ?? null,
          ipHash: admin.ipHash ?? null,
        });
      }
      if (def.status === 204) res.status(204).end();
      else res.status(def.status ?? 200).json(out.body);
    });
  }
  return router;
}

/** Route metadata for tests (authorization matrix) and docs. */
export function adminRouteTable(): {
  method: Method;
  path: string;
  permission: Permission | null;
  stepUp: boolean;
}[] {
  const stub = new Proxy(
    {},
    { get: () => new Proxy({}, { get: () => () => undefined }) },
  ) as AdminServices;
  return adminRoutes(stub).map((d) => ({
    method: d.method,
    path: d.path,
    permission: d.permission,
    stepUp: Boolean(d.stepUp),
  }));
}

export function registerAdminOpenApi(registry: ApiRegistry): void {
  const common = {
    401: problemResponse('Not signed in, or MFA_REQUIRED / ADMIN_SESSION_EXPIRED'),
    403: problemResponse('FORBIDDEN (missing permission) or STEP_UP_REQUIRED'),
  };
  const auth = ['Admin: sign-in'];
  registry.registerPath({
    method: 'post',
    path: '/v1/admin/auth/login',
    tags: auth,
    summary: 'Staff sign-in, step 1: email and password',
    description:
      'Non-staff accounts get the same INVALID_CREDENTIALS answer as a wrong password. Then call /v1/auth/mfa/password (if passwordChangeRequired), /v1/auth/mfa/enrol (if enrolmentRequired) and /v1/auth/mfa/verify.',
    request: { body: jsonContent(AdminLoginBody) },
    responses: {
      200: {
        description: 'Password accepted; verify with TOTP next',
        content: jsonContent(MfaChallenge).content,
      },
      401: problemResponse('INVALID_CREDENTIALS'),
      429: problemResponse('TOO_MANY_ATTEMPTS'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/mfa/password',
    tags: auth,
    summary: 'Set a new password (first sign-in with a temporary password)',
    request: { body: jsonContent(MfaPasswordBody) },
    responses: {
      200: { description: 'A fresh challenge', content: jsonContent(MfaChallenge).content },
      401: problemResponse('INVALID_TOKEN: the mfaToken expired'),
      409: problemResponse('No password change pending'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/mfa/enrol',
    tags: auth,
    summary: 'Start authenticator enrolment: the secret and an otpauth:// URI for a QR code',
    request: { body: jsonContent(MfaTokenBody) },
    responses: {
      200: {
        description: 'Scan, then confirm with /v1/auth/mfa/verify',
        content: jsonContent(
          z.object({ secret: z.string(), otpauthUri: z.string() }).meta({ id: 'MfaEnrolment' }),
        ).content,
      },
      409: problemResponse('Already enrolled, or PASSWORD_CHANGE_REQUIRED'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/auth/mfa/verify',
    tags: auth,
    summary:
      'Staff sign-in, step 2: a 6-digit code (or a recovery code); starts an 8-hour admin session',
    request: { body: jsonContent(MfaVerifyBody) },
    responses: {
      200: { description: 'Signed in', content: jsonContent(StaffTokens).content },
      401: problemResponse('INVALID_CODE or INVALID_TOKEN'),
      409: problemResponse('PASSWORD_CHANGE_REQUIRED, or not enrolled yet'),
      429: problemResponse('TOO_MANY_ATTEMPTS'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/admin/auth/invite/accept',
    tags: auth,
    summary: 'Accept a staff invitation: set a password (and date of birth for a new account)',
    request: { body: jsonContent(InviteAcceptBody) },
    responses: {
      200: {
        description: 'Done; sign in next',
        content: jsonContent(
          z.object({ email: z.string(), role: z.enum(ROLES) }).meta({ id: 'InviteAccepted' }),
        ).content,
      },
      400: problemResponse('INVALID_LINK'),
    },
  });

  const defs = adminRoutes(
    new Proxy({}, { get: () => new Proxy({}, { get: () => () => undefined }) }) as AdminServices,
  );
  for (const full of defs) {
    const def = { ...full, stepUp: Boolean(full.stepUp) };
    const notes = [
      def.permission ? `Permission: \`${def.permission}\`.` : 'Any staff member.',
      def.stepUp ? 'Needs step-up (POST /v1/admin/step-up within 5 minutes).' : '',
      isWrite(def.method) ? 'Audited.' : '',
      full.description ?? '',
    ]
      .filter(Boolean)
      .join(' ');
    registry.registerPath({
      method: def.method,
      path: toOpenApiPath(def.path),
      tags: [full.tag],
      summary: full.summary,
      description: notes,
      security: secured,
      request: {
        ...(full.params ? { params: full.params as z.ZodObject } : {}),
        ...(full.query ? { query: full.query as z.ZodObject } : {}),
        ...(full.body ? { body: jsonContent(full.body) } : {}),
      },
      responses: {
        [full.status ?? 200]: full.response
          ? { description: 'OK', content: jsonContent(full.response).content }
          : { description: 'Done' },
        400: problemResponse('VALIDATION_FAILED'),
        ...common,
        404: problemResponse('Not found'),
        409: problemResponse('Conflict (state does not allow this)'),
      },
    });
  }
}
