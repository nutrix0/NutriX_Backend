import mongoose from 'mongoose';
import { AiUsage } from '../../ai/usage.model.js';
import type { AiService } from '../../ai/ai.service.js';
import type { AiBudget } from '../../ai/budget.js';
import { deriveKey } from '../../core/crypto/keys.js';
import type { Logger } from '../../core/logger.js';
import type { LoginThrottle } from '../auth/login-throttle.js';
import type { PasswordHasher } from '../auth/password.js';
import type { SessionService } from '../auth/session.service.js';
import type { TokenService } from '../auth/tokens.js';
import type { TransactionRunner } from '../auth/auth.service.js';
import {
  BillingEvent,
  EntitlementGrant,
  Payment,
  Subscription,
} from '../billing/billing.models.js';
import type { BillingService } from '../billing/billing.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { EmailOutbox } from '../email/email.outbox.js';
import type { NotificationService } from '../progress/notification.service.js';
import type { PrivacyService } from '../privacy/privacy.service.js';
import { Profile } from '../profile/profile.model.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { FieldCipher } from '../security/field-cipher.js';
import { User } from '../users/user.model.js';
import {
  ActivityDay,
  AdminCounter,
  AdminSession,
  AnalyticsDaily,
  AuditLog,
  Campaign,
  ConfigHistory,
  Feedback,
  StaffInvite,
  StaffSecurity,
  SupportTicket,
} from './admin.models.js';
import { AdminAiService, AdminBillingService } from './admin-billing.service.js';
import { AdminUsersService } from './admin-users.service.js';
import { AnalyticsService, type RawCollection } from './analytics.service.js';
import { AuditService } from './audit.service.js';
import { CampaignService } from './campaign.service.js';
import { ConfigService, type ConfigEnvDefaults } from './config.service.js';
import { StaffAuthService } from './staff-auth.service.js';
import { StaffService } from './staff.service.js';
import { SupportService } from './support.service.js';

export interface AdminServices {
  staffAuth: StaffAuthService;
  staff: StaffService;
  audit: AuditService;
  config: ConfigService;
  users: AdminUsersService;
  billingAdmin: AdminBillingService;
  billing: BillingService;
  ai: AdminAiService;
  campaigns: CampaignService;
  support: SupportService;
  analytics: AnalyticsService;
}

const rawCollection = (name: string) =>
  mongoose.connection.collection(name) as unknown as RawCollection;

/** Built early in the container: AI, ads and billing read their runtime settings from it. */
export function buildConfigService(env: ConfigEnvDefaults, logger: Logger, now?: () => Date) {
  return new ConfigService({
    collection: () => mongoose.connection.collection('system_config'),
    history: ConfigHistory,
    env,
    logger,
    ...(now ? { now } : {}),
  });
}

export function buildAnalyticsService(logger: Logger, now?: () => Date) {
  return new AnalyticsService({
    activity: ActivityDay,
    daily: AnalyticsDaily,
    collection: (name) => rawCollection(name),
    logger,
    ...(now ? { now } : {}),
  });
}

/** Runtime AI settings for AiService (kill switch, prices, routing). */
export function aiSettingsFrom(config: ConfigService, env: ConfigEnvDefaults) {
  return {
    killSwitch: () => config.get('aiKillSwitch'),
    prices: () => config.peek('aiPrices'),
    resolveModel: async (model: string) => {
      const routing = await config.get('aiRouting');
      if (model === env.aiModelDefault) return routing.default;
      if (model === env.aiModelEscalation) return routing.escalation;
      return model;
    },
  };
}

export interface AdminBuildDeps {
  masterKey: string;
  adminBaseUrl: string;
  webBaseUrl: string;
  config: ConfigService;
  analytics: AnalyticsService;
  sessions: SessionService;
  tokens: TokenService;
  hasher: PasswordHasher;
  throttle: LoginThrottle;
  cipher: FieldCipher;
  consents: ConsentService;
  profiles: ProfileService;
  outbox: EmailOutbox;
  transaction: TransactionRunner;
  entitlements: EntitlementService;
  privacy: PrivacyService;
  billing: BillingService;
  notifications: NotificationService;
  aiService: AiService;
  aiBudget: AiBudget;
  aiConfigured: () => boolean;
  /** Counted (never read) for the user summary. */
  activityCollections: Record<string, { countDocuments(filter: object): Promise<number> }>;
  enqueueCampaign?: (campaignId: string) => Promise<void>;
  logger: Logger;
  now?: () => Date;
}

export function buildAdminServices(d: AdminBuildDeps): AdminServices {
  const now = d.now ? { now: d.now } : {};
  const audit = new AuditService({ model: AuditLog, logger: d.logger, ...now });
  const staffAuth = new StaffAuthService({
    users: User,
    security: StaffSecurity,
    adminSessions: AdminSession,
    sessions: d.sessions,
    tokens: d.tokens,
    hasher: d.hasher,
    throttle: d.throttle,
    throttleKey: deriveKey(d.masterKey, 'login-throttle'),
    cipher: d.cipher,
    mfaTokenKey: deriveKey(d.masterKey, 'admin-mfa-token'),
    recoveryPepper: deriveKey(d.masterKey, 'admin-recovery-codes'),
    logger: d.logger,
    ...now,
  });
  const staff = new StaffService({
    users: User,
    invites: StaffInvite,
    staffAuth,
    hasher: d.hasher,
    consents: d.consents,
    profiles: d.profiles,
    outbox: d.outbox,
    transaction: d.transaction,
    adminBaseUrl: d.adminBaseUrl,
    logger: d.logger,
    ...now,
  });
  const users = new AdminUsersService({
    users: User,
    sessions: d.sessions,
    staffAuth,
    entitlements: d.entitlements,
    consents: d.consents,
    profiles: d.profiles,
    privacy: d.privacy,
    billing: d.billing,
    subscriptions: Subscription,
    payments: Payment,
    grants: EntitlementGrant,
    activityCollections: d.activityCollections,
    ...now,
  });
  const ai = new AdminAiService({
    usage: AiUsage,
    pseudonymKey: deriveKey(d.masterKey, 'admin-ai-pseudonyms'),
    status: async () => {
      const [killSwitch, routing, budget, spent, reason] = await Promise.all([
        d.config.get('aiKillSwitch'),
        d.config.get('aiRouting'),
        d.config.get('aiDailyBudget'),
        d.aiBudget.spentTodayMicroUsd(),
        d.aiService.unavailableReason(),
      ]);
      return {
        configured: d.aiConfigured(),
        killSwitch,
        unavailableReason: reason,
        dailyBudgetUsd: budget,
        spentTodayUsd: spent / 1_000_000,
        routing,
      };
    },
  });
  const campaigns = new CampaignService({
    campaigns: Campaign,
    users: User,
    profiles: Profile as never,
    entitlements: d.entitlements,
    consents: d.consents,
    notifications: d.notifications,
    batchPauseMs: 1_000,
    logger: d.logger,
    ...(d.enqueueCampaign ? { enqueueSend: d.enqueueCampaign } : {}),
    ...now,
  });
  const support = new SupportService({
    tickets: SupportTicket,
    feedback: Feedback,
    counters: AdminCounter,
    users: User,
    notifications: d.notifications,
    outbox: d.outbox,
    webBaseUrl: d.webBaseUrl,
    logger: d.logger,
    ...now,
  });
  return {
    staffAuth,
    staff,
    audit,
    config: d.config,
    users,
    billingAdmin: new AdminBillingService({
      subscriptions: Subscription,
      payments: Payment,
      events: BillingEvent,
    }),
    billing: d.billing,
    ai,
    campaigns,
    support,
    analytics: d.analytics,
  };
}
