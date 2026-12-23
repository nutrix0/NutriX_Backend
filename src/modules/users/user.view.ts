import { z } from 'zod';
import type { UserDoc } from './user.model.js';
import { ROLES } from './roles.js';
import type { Types } from 'mongoose';

export const MeResponse = z
  .object({
    id: z.string(),
    email: z.string(),
    emailVerified: z.boolean(),
    role: z.enum(ROLES),
    status: z.enum(['active', 'suspended', 'pending_deletion']),
    dob: z.string().describe('YYYY-MM-DD'),
    locale: z.enum(['en', 'hi']),
    timezone: z.string(),
    units: z.enum(['metric', 'imperial']),
    authProviders: z.array(z.enum(['password', 'google'])),
    hasPassword: z.boolean(),
    displayName: z.string().nullable(),
    onboarding: z.object({
      completed: z.boolean(),
      completedSteps: z.array(z.string()),
      nextStep: z.string().nullable(),
    }),
    createdAt: z.string(),
    entitlement: z
      .object({
        tier: z.enum(['free', 'premium']),
        status: z.enum(['active', 'grace', 'on_hold', 'paused', 'cancelled', 'expired']).nullable(),
        planId: z.enum(['premium_monthly', 'premium_yearly']).nullable(),
        currentPeriodEnd: z.string().nullable(),
        cancelAtPeriodEnd: z.boolean(),
      })
      .describe('Free or Premium; details in GET /v1/billing/entitlement'),
    deletionScheduledFor: z
      .string()
      .nullable()
      .describe(
        'When the account is scheduled to be permanently deleted (ISO instant), or null. While set, show a banner with "Cancel deletion" (DELETE /v1/privacy/deletion).',
      ),
  })
  .meta({ id: 'Me' });
export type MeResponse = z.infer<typeof MeResponse>;

export type EntitlementSummary = MeResponse['entitlement'];
export const FREE_SUMMARY: EntitlementSummary = {
  tier: 'free',
  status: null,
  planId: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
};

export type UserWithId = UserDoc & { _id: Types.ObjectId; createdAt: Date };

export function toMe(
  user: UserWithId,
  profile: { displayName: string | null; onboarding: MeResponse['onboarding'] },
  deletionScheduledFor: Date | null = null,
  entitlement: EntitlementSummary = FREE_SUMMARY,
): MeResponse {
  return {
    id: user._id.toString(),
    email: user.email,
    emailVerified: Boolean(user.emailVerifiedAt),
    role: user.role,
    status: user.status,
    dob: user.dob.toISOString().slice(0, 10),
    locale: user.locale,
    timezone: user.timezone,
    units: user.units,
    authProviders: [...new Set(user.authProviders.map((p) => p.provider))],
    hasPassword: user.authProviders.some((p) => p.provider === 'password'),
    displayName: profile.displayName,
    onboarding: profile.onboarding,
    createdAt: user.createdAt.toISOString(),
    entitlement,
    deletionScheduledFor: deletionScheduledFor?.toISOString() ?? null,
  };
}
