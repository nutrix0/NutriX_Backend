import type { Request } from 'express';
import mongoose, { Types, type Model } from 'mongoose';
import { AiService } from './ai/ai.service.js';
import { AiBudget } from './ai/budget.js';
import { ClaudeProvider } from './ai/claude.provider.js';
import type { AiCounterStore } from './ai/counters.js';
import { DisabledProvider } from './ai/disabled.provider.js';
import { AiJob } from './ai/generation/ai-job.model.js';
import type { AiJobQueue } from './ai/generation/job-queue.js';
import { PlanGenerationService } from './ai/generation/plan-generation.service.js';
import { AiQuotaService } from './ai/quota.js';
import type { AiProvider } from './ai/types.js';
import { AiUsage } from './ai/usage.model.js';
import type { Env } from './config/env.js';
import { LocalKeyWrapper } from './core/crypto/envelope.js';
import { deriveKey } from './core/crypto/keys.js';
import { ipHasher } from './core/http/context.js';
import { IdempotencyRecord } from './core/http/idempotency.js';
import type { Logger } from './core/logger.js';
import { AuthCode } from './modules/auth/auth-code.model.js';
import { AuthCodeService, DEFAULT_AUTH_CODE_CONFIG } from './modules/auth/auth-code.service.js';
import { requireAuth, type AuthGuard } from './modules/auth/auth.middleware.js';
import { AuthService, type TransactionRunner } from './modules/auth/auth.service.js';
import { JoseGoogleVerifier, type GoogleIdTokenVerifier } from './modules/auth/google.js';
import type { LoginThrottle } from './modules/auth/login-throttle.js';
import { PasswordHasher } from './modules/auth/password.js';
import type { RevocationList } from './modules/auth/revocation.js';
import { Session } from './modules/auth/session.model.js';
import { SessionService } from './modules/auth/session.service.js';
import { TokenService } from './modules/auth/tokens.js';
import { CoachMemoryService } from './modules/coach/coach-memory.service.js';
import { CoachProposalService } from './modules/coach/coach-proposals.service.js';
import {
  CoachConversation,
  CoachMemory,
  CoachMessage,
  CoachProposal,
} from './modules/coach/coach.models.js';
import { CoachService } from './modules/coach/coach.service.js';
import { Consent } from './modules/consents/consent.model.js';
import { ConsentService } from './modules/consents/consent.service.js';
import type { EmailOutbox } from './modules/email/email.outbox.js';
import {
  aiSettingsFrom,
  buildAdminServices,
  buildAnalyticsService,
  buildConfigService,
  type AdminServices,
} from './modules/admin/admin.container.js';
import {
  ActivityDay,
  AdminSession,
  Feedback,
  StaffSecurity,
  SupportTicket,
} from './modules/admin/admin.models.js';
import { HealthProfile } from './modules/health/health-profile.model.js';
import { HealthProfileService } from './modules/health/health-profile.service.js';
import { LegalDocuments } from './modules/legal/legal-documents.js';
import { buildAdapters } from './modules/cms/adapters.js';
import { contentAuditFrom, type ContentAudit } from './modules/cms/audit.js';
import { CmsService } from './modules/cms/cms.service.js';
import {
  HttpWebRevalidator,
  NoopRevalidator,
  type WebRevalidator,
} from './modules/cms/revalidate.js';
import { ContentRevision, ContentVersion } from './modules/cms/revision.model.js';
import { DietContextService } from './modules/nutrition/diet-context.js';
import { FoodLogEntry, WaterEntry } from './modules/nutrition/food-log.model.js';
import { FoodLogService } from './modules/nutrition/food-log.service.js';
import { Food, Recipe } from './modules/nutrition/food.model.js';
import { MealPlan } from './modules/nutrition/meal-plan.model.js';
import { MealPlanService } from './modules/nutrition/meal-plan.service.js';
import { NutritionLibrary } from './modules/nutrition/nutrition-library.js';
import { Profile } from './modules/profile/profile.model.js';
import { ProfileService } from './modules/profile/profile.service.js';
import { FieldCipher } from './modules/security/field-cipher.js';
import { TargetsRecord } from './modules/targets/targets.model.js';
import { TARGET_INPUT_STEPS, TargetsService } from './modules/targets/targets.service.js';
import { UserKey } from './modules/security/user-key.model.js';
import { User } from './modules/users/user.model.js';
import { Exercise } from './modules/workouts/exercise.model.js';
import { ExerciseLibrary } from './modules/workouts/exercise-library.js';
import { PersonalRecord } from './modules/workouts/personal-record.model.js';
import { TrainingContextService } from './modules/workouts/training-context.js';
import { WorkoutPlan } from './modules/workouts/workout-plan.model.js';
import { WorkoutPlanService } from './modules/workouts/workout-plan.service.js';
import { WorkoutScheduleService } from './modules/workouts/workout-schedule.service.js';
import { WorkoutSession } from './modules/workouts/workout-session.model.js';
import { WorkoutSessionService } from './modules/workouts/workout-session.service.js';
import { DashboardService } from './modules/progress/dashboard.service.js';
import {
  Notification,
  NotificationPreferences,
  PushToken,
} from './modules/progress/notification.models.js';
import { NotificationService, type UserLite } from './modules/progress/notification.service.js';
import { ReminderService, WeeklyReportService } from './modules/progress/progress-jobs.js';
import { ProgressLogService } from './modules/progress/progress-log.service.js';
import {
  Achievement,
  BodyMetric,
  SleepLog,
  StepLog,
  UserAchievement,
  WeeklyReport,
} from './modules/progress/progress.models.js';
import { ProgressService } from './modules/progress/progress.service.js';
import {
  clean,
  DataExporter,
  maskToken,
  type ExportSection,
} from './modules/privacy/data-export.js';
import {
  AccountDeletion,
  DeletionLink,
  DeletionRecord,
  PrivacyAudit,
} from './modules/privacy/privacy.models.js';
import { PrivacyService, type ErasureStep } from './modules/privacy/privacy.service.js';
import { DisabledPushSender, ExpoPushSender, type PushSender } from './modules/progress/push.js';
import {
  ADMOB_TEST_UNITS,
  AdRewardService,
  AdsService,
  GoogleAdMobKeys,
  type AdMobKeySource,
} from './modules/billing/ads.js';
import {
  AdCredit,
  BillingCounter,
  BillingCustomer,
  BillingEvent,
  EntitlementGrant,
  Payment,
  Subscription,
} from './modules/billing/billing.models.js';
import {
  BillingService,
  systemConfigStore,
  type RazorpaySettings,
} from './modules/billing/billing.service.js';
import {
  EntitlementService,
  MemoryEntitlementCache,
  summaryOf,
  type EntitlementCache,
} from './modules/billing/entitlement.service.js';
import {
  GooglePlayPublisher,
  GooglePubSubVerifier,
  UnconfiguredPlayPublisher,
  type PlayPublisher,
  type RtdnVerifier,
} from './modules/billing/play.js';
import { RazorpayHttpClient, type RazorpayApi } from './modules/billing/razorpay.js';

export type ServicesEnv = Pick<
  Env,
  | 'JWT_PRIVATE_KEY'
  | 'JWT_KEY_ID'
  | 'JWT_PREVIOUS_PUBLIC_KEYS'
  | 'JWT_ISSUER'
  | 'JWT_AUDIENCE'
  | 'ACCESS_TOKEN_TTL_SEC'
  | 'REFRESH_TOKEN_TTL_DAYS'
  | 'REFRESH_TOKEN_ABSOLUTE_DAYS'
  | 'DATA_ENCRYPTION_MASTER_KEY'
  | 'DATA_ENCRYPTION_KEY_ID'
  | 'PASSWORD_HASH_MEMORY_KIB'
  | 'PASSWORD_HASH_TIME_COST'
  | 'GOOGLE_OAUTH_CLIENT_IDS'
  | 'AUTH_REGISTER_LIMIT_PER_HOUR'
  | 'REDIS_KEY_PREFIX'
  | 'ANTHROPIC_API_KEY'
  | 'AI_MODEL_DEFAULT'
  | 'AI_MODEL_ESCALATION'
  | 'AI_DAILY_BUDGET_USD'
  | 'AI_TIMEOUT_MS'
  | 'AI_MAX_RETRIES'
  | 'PUSH_ENABLED'
  | 'EXPO_ACCESS_TOKEN'
  | 'WEB_BASE_URL'
  | 'WEB_REVALIDATE_URL'
  | 'WEB_REVALIDATE_SECRET'
  | 'ADMIN_BASE_URL'
  | 'NODE_ENV'
  | 'RAZORPAY_KEY_ID'
  | 'RAZORPAY_KEY_SECRET'
  | 'RAZORPAY_WEBHOOK_SECRET'
  | 'RAZORPAY_API_BASE_URL'
  | 'GOOGLE_PLAY_PACKAGE_NAME'
  | 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'
  | 'PLAY_RTDN_AUDIENCE'
  | 'PLAY_RTDN_SERVICE_ACCOUNT_EMAIL'
  | 'ADS_ENABLED'
  | 'ADMOB_ANDROID_BANNER_UNIT_ID'
  | 'ADMOB_ANDROID_NATIVE_UNIT_ID'
  | 'ADMOB_ANDROID_REWARDED_UNIT_ID'
  | 'ADS_REWARDED_ENABLED'
>;

/** Things that talk to Redis, queues or the network; swapped for in-memory fakes in tests. */
export interface Adapters {
  revocations: RevocationList;
  throttle: LoginThrottle;
  outbox: EmailOutbox;
  google?: GoogleIdTokenVerifier;
  transaction?: TransactionRunner;
  /** Quota and spend counters (Redis in production). */
  aiCounters: AiCounterStore;
  /** Overrides the provider built from ANTHROPIC_API_KEY (tests use a scripted one). */
  aiProvider?: AiProvider;
  /** Where generation jobs go (BullMQ in production). Default: run in this process. */
  aiJobs?: AiJobQueue;
  /** Push delivery. Default: Expo Push API, or nothing when PUSH_ENABLED=false. */
  push?: PushSender;
  /** Clock for the progress services (streaks, reminders, reports); tests pin local times. */
  clock?: () => Date;
  /** Razorpay API. Default: HTTP client from RAZORPAY_KEY_*; null switches web checkout off. */
  razorpay?: RazorpayApi | null;
  /** Google Play Developer API. Default: from GOOGLE_PLAY_SERVICE_ACCOUNT_JSON, else unconfigured. */
  play?: PlayPublisher;
  /** Verifies Pub/Sub push tokens for Play notifications. */
  rtdn?: RtdnVerifier;
  /** Entitlement cache (Redis in production). Default: in-process. */
  entitlementCache?: EntitlementCache;
  /** AdMob SSV public keys. Default: fetched from Google. */
  admobKeys?: AdMobKeySource;
  /** Sends a notification campaign in the background (BullMQ). Default: in-process. */
  campaignJobs?: { enqueue(campaignId: string): Promise<void> };
  /** CMS transition sink. Default: structured log lines. */
  contentAudit?: ContentAudit;
  /** Website revalidation after CMS publishes. Default: HTTP when configured, else none. */
  webRevalidator?: WebRevalidator;
}

export interface Services {
  auth: AuthService;
  sessions: SessionService;
  consents: ConsentService;
  profiles: ProfileService;
  health: HealthProfileService;
  targets: TargetsService;
  exercises: ExerciseLibrary;
  training: TrainingContextService;
  workoutPlans: WorkoutPlanService;
  workoutSessions: WorkoutSessionService;
  workoutSchedule: WorkoutScheduleService;
  foods: NutritionLibrary;
  diet: DietContextService;
  mealPlans: MealPlanService;
  foodLogs: FoodLogService;
  ai: AiService;
  aiQuota: AiQuotaService;
  planGeneration: PlanGenerationService;
  coach: CoachService;
  coachProposals: CoachProposalService;
  coachMemories: CoachMemoryService;
  progressLogs: ProgressLogService;
  progress: ProgressService;
  notifications: NotificationService;
  weeklyReports: WeeklyReportService;
  reminders: ReminderService;
  dashboard: DashboardService;
  privacy: PrivacyService;
  entitlements: EntitlementService;
  billing: BillingService;
  ads: AdsService;
  adRewards: AdRewardService;
  legal: LegalDocuments;
  /** Content CMS (Phase 10). */
  cms: CmsService;
  /** Admin core (Phase 10): staff auth, audit, users, billing, AI, config, campaigns, support. */
  admin: AdminServices;
  requireAuth: AuthGuard;
  hashIp: (req: Request) => string | undefined;
  registerLimitPerHour: number;
  logger: Logger;
}

export const mongooseTransaction: TransactionRunner = (fn) => mongoose.connection.transaction(fn);

/** Composition root: builds every application service from config and adapters. */
export function buildServices(env: ServicesEnv, logger: Logger, adapters: Adapters): Services {
  const tokens = new TokenService({
    privateKeyPemBase64: env.JWT_PRIVATE_KEY,
    keyId: env.JWT_KEY_ID,
    previousPublicKeysJson: env.JWT_PREVIOUS_PUBLIC_KEYS,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTokenTtlSec: env.ACCESS_TOKEN_TTL_SEC,
  });
  const sessions = new SessionService(
    Session,
    adapters.revocations,
    {
      refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
      absoluteTtlDays: env.REFRESH_TOKEN_ABSOLUTE_DAYS,
      accessTokenTtlSec: env.ACCESS_TOKEN_TTL_SEC,
    },
    logger,
  );
  const consents = new ConsentService(Consent);
  const profiles = new ProfileService(Profile);
  const cipher = new FieldCipher(
    UserKey,
    new LocalKeyWrapper(env.DATA_ENCRYPTION_MASTER_KEY, env.DATA_ENCRYPTION_KEY_ID),
  );
  const health = new HealthProfileService(HealthProfile, cipher, consents);
  const targets = new TargetsService({ model: TargetsRecord, profiles, users: User, health });

  // Targets follow the inputs they're computed from.
  profiles.onChange(async (userId, change) => {
    if (change.completedNow) {
      await targets.refresh(userId, 'onboarding');
    } else if (
      change.onboardingCompleted &&
      change.steps.some((s) => TARGET_INPUT_STEPS.includes(s))
    ) {
      await targets.refresh(
        userId,
        change.steps.includes('goal') ? 'goal_change' : 'profile_update',
      );
    }
  });
  health.onChange(async (userId) => {
    await targets.refresh(userId, 'health_update');
  });

  const exercises = new ExerciseLibrary(Exercise);
  const training = new TrainingContextService({ profiles, health, targets, users: User });
  const transaction = adapters.transaction ?? mongooseTransaction;
  const workoutPlans = new WorkoutPlanService({
    model: WorkoutPlan,
    library: exercises,
    context: training,
    transaction,
  });
  const workoutSessions = new WorkoutSessionService({
    model: WorkoutSession,
    records: PersonalRecord,
    plans: WorkoutPlan,
    library: exercises,
    context: training,
  });
  const workoutSchedule = new WorkoutScheduleService({
    plans: workoutPlans,
    sessions: workoutSessions,
    sessionModel: WorkoutSession,
    library: exercises,
    context: training,
  });
  // A newly onboarded user gets a starter plan built from their answers.
  profiles.onChange(async (userId, change) => {
    if (!change.completedNow) return;
    try {
      await workoutPlans.ensureStarterPlan(userId);
    } catch (err) {
      // Onboarding must not fail because of the plan; the app offers "create plan" instead.
      logger.warn({ err, userId }, 'starter workout plan not created');
    }
  });
  const foods = new NutritionLibrary({ foods: Food, recipes: Recipe });
  const diet = new DietContextService({ profiles, health, targets, training });
  const mealPlans = new MealPlanService({
    model: MealPlan,
    library: foods,
    context: diet,
    workoutPlans: WorkoutPlan,
    transaction,
    logger,
  });
  const foodLogs = new FoodLogService({
    entries: FoodLogEntry,
    water: WaterEntry,
    plans: MealPlan,
    library: foods,
    context: diet,
  });
  // ...and this week's meal plan.
  profiles.onChange(async (userId, change) => {
    if (!change.completedNow) return;
    try {
      await mealPlans.ensureCurrentPlan(userId);
    } catch (err) {
      // Onboarding must not fail because of the plan; GET /meal-plans/current builds it later.
      logger.warn({ err, userId }, 'first meal plan not created');
    }
  });

  // Withdrawing health consent erases health answers and every target computed from them.
  consents.onWithdraw('health_data_processing', async (userId) => {
    await health.deleteForUser(userId);
    await targets.purgeHealthInfluenced(userId);
  });

  // ----- Admin runtime settings (Phase 10): read by AI, ads and billing ----------------------
  const adminEnvDefaults = {
    aiDailyBudgetUsd: env.AI_DAILY_BUDGET_USD,
    aiModelDefault: env.AI_MODEL_DEFAULT,
    aiModelEscalation: env.AI_MODEL_ESCALATION,
  };
  const adminConfig = buildConfigService(adminEnvDefaults, logger, adapters.clock);
  const analytics = buildAnalyticsService(logger, adapters.clock);

  // ----- AI (Phase 6): disabled unless an API key is configured --------------------------
  const aiProvider =
    adapters.aiProvider ??
    (env.ANTHROPIC_API_KEY
      ? new ClaudeProvider({
          apiKey: env.ANTHROPIC_API_KEY,
          timeoutMs: env.AI_TIMEOUT_MS,
          maxRetries: env.AI_MAX_RETRIES,
        })
      : new DisabledProvider());
  const aiBudget = new AiBudget({
    store: adapters.aiCounters,
    prefix: env.REDIS_KEY_PREFIX,
    dailyBudgetUsd: env.AI_DAILY_BUDGET_USD,
    budgetUsd: () => adminConfig.get('aiDailyBudget'),
  });
  const ai = new AiService({
    provider: aiProvider,
    budget: aiBudget,
    ledger: AiUsage,
    logger,
    settings: aiSettingsFrom(adminConfig, adminEnvDefaults),
  });
  // ----- Billing (Phase 9): who has Premium decides AI quotas and ads ---------------------------
  const entitlements = new EntitlementService({
    subscriptions: Subscription,
    grants: EntitlementGrant,
    cache: adapters.entitlementCache ?? new MemoryEntitlementCache(),
    prefix: env.REDIS_KEY_PREFIX,
    ...(adapters.clock ? { now: adapters.clock } : {}),
  });
  const aiQuota = new AiQuotaService({
    store: adapters.aiCounters,
    prefix: env.REDIS_KEY_PREFIX,
    tierOf: (userId) => entitlements.tierOf(userId),
    rules: () => adminConfig.get('aiQuotas'),
  });
  const inProcessJobs: AiJobQueue = {
    enqueue: (jobId) => {
      setImmediate(() => {
        void planGeneration.run(jobId);
      });
      return Promise.resolve();
    },
  };
  const planGeneration: PlanGenerationService = new PlanGenerationService({
    jobs: AiJob,
    ai,
    quota: aiQuota,
    consents,
    mealPlans,
    workoutPlans,
    diet,
    training,
    exercises,
    queue: adapters.aiJobs ?? inProcessJobs,
    models: { default: env.AI_MODEL_DEFAULT, escalation: env.AI_MODEL_ESCALATION },
    logger,
  });

  // ----- Coach chat (Phase 6): streamed replies, read-only tools, proposals, memories ---------
  const coachProposals = new CoachProposalService({
    model: CoachProposal,
    targets,
    profiles,
    mealPlans,
    workoutPlans,
  });
  const coachMemories = new CoachMemoryService({
    model: CoachMemory,
    consents,
    ai,
    aiModel: env.AI_MODEL_DEFAULT,
    logger,
  });
  const coach = new CoachService({
    conversations: CoachConversation,
    messages: CoachMessage,
    proposalModel: CoachProposal,
    ai,
    quota: aiQuota,
    consents,
    proposals: coachProposals,
    memories: coachMemories,
    tools: {
      targets,
      mealPlans,
      foodLogs,
      foods,
      diet,
      workoutPlans,
      workoutSchedule,
      workoutSessions,
      exercises,
      training,
    },
    context: { profiles, targets, training, workoutSchedule, workoutSessions, foodLogs },
    aiModel: env.AI_MODEL_DEFAULT,
    logger,
  });
  // Withdrawing the memory consent forgets everything the coach remembered.
  consents.onWithdraw('ai_memory', async (userId) => {
    await coachMemories.deleteForUser(userId);
  });

  // ----- Progress (Phase 7): body metrics, sleep, steps, streaks, badges, reports, inbox --------
  const users = User as unknown as Model<UserLite & { createdAt: Date }>;
  const clock = adapters.clock ? { now: adapters.clock } : {};
  const notifications = new NotificationService({
    notifications: Notification,
    preferences: NotificationPreferences,
    tokens: PushToken,
    users,
    push:
      adapters.push ??
      (env.PUSH_ENABLED
        ? new ExpoPushSender({ accessToken: env.EXPO_ACCESS_TOKEN })
        : new DisabledPushSender()),
    logger,
    ...clock,
  });
  const progressLogs = new ProgressLogService({
    bodyMetrics: BodyMetric,
    sleep: SleepLog,
    steps: StepLog,
    profiles,
    training,
    logger,
    ...clock,
  });
  const progress = new ProgressService({
    sessions: WorkoutSession,
    plans: WorkoutPlan,
    records: PersonalRecord,
    foodEntries: FoodLogEntry,
    water: WaterEntry,
    bodyMetrics: BodyMetric,
    sleep: SleepLog,
    steps: StepLog,
    achievements: Achievement,
    userAchievements: UserAchievement,
    diet,
    targets,
    profiles,
    training,
    exercises,
    notifications,
    logger,
    ...clock,
  });
  const weeklyReports = new WeeklyReportService({
    reports: WeeklyReport,
    users,
    progress,
    profiles,
    notifications,
    logger,
    ...clock,
  });
  const reminders = new ReminderService({
    preferences: NotificationPreferences,
    users,
    plans: WorkoutPlan,
    sessions: WorkoutSession,
    foodEntries: FoodLogEntry,
    water: WaterEntry,
    diet,
    notifications,
    logger,
    ...clock,
  });
  const dashboard = new DashboardService({
    progress,
    schedule: workoutSchedule,
    foodLogs,
    notifications,
    weeklyReports,
    coachProposals,
    ai,
    sleep: SleepLog,
    steps: StepLog,
  });

  const razorpayApi =
    adapters.razorpay !== undefined
      ? adapters.razorpay
      : env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET
        ? new RazorpayHttpClient({
            keyId: env.RAZORPAY_KEY_ID,
            keySecret: env.RAZORPAY_KEY_SECRET,
            ...(env.RAZORPAY_API_BASE_URL ? { baseUrl: env.RAZORPAY_API_BASE_URL } : {}),
          })
        : null;
  const razorpay: RazorpaySettings | null = razorpayApi
    ? {
        api: razorpayApi,
        keySecret: env.RAZORPAY_KEY_SECRET ?? '',
        webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
        mode: razorpayApi.keyId.startsWith('rzp_live_') ? 'live' : 'test',
      }
    : null;
  const play =
    adapters.play ??
    (env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
      ? GooglePlayPublisher.fromFile(
          env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON,
          env.GOOGLE_PLAY_PACKAGE_NAME,
        )
      : new UnconfiguredPlayPublisher(env.GOOGLE_PLAY_PACKAGE_NAME));
  const billing = new BillingService({
    subscriptions: Subscription,
    payments: Payment,
    events: BillingEvent,
    grants: EntitlementGrant,
    customers: BillingCustomer,
    counters: BillingCounter,
    users: User,
    config: systemConfigStore(() => mongoose.connection.collection('system_config')),
    entitlements,
    razorpay,
    play,
    rtdn:
      adapters.rtdn ??
      new GooglePubSubVerifier(env.PLAY_RTDN_AUDIENCE, env.PLAY_RTDN_SERVICE_ACCOUNT_EMAIL),
    playAccountKey: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'play-account-id'),
    subjectPepper: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'privacy-subject'),
    aiEnabled: () => ai.configured,
    highlightPlanId: () => adminConfig.peek('billingDisplay').highlightPlanId,
    logger,
    ...(adapters.clock ? { now: adapters.clock } : {}),
  });
  const ads = new AdsService({
    entitlements,
    overrides: () => adminConfig.get('ads'),
    settings: {
      enabled: env.ADS_ENABLED,
      production: env.NODE_ENV === 'production',
      rewardedEnabled: env.ADS_REWARDED_ENABLED,
      units: {
        banner: env.ADMOB_ANDROID_BANNER_UNIT_ID || ADMOB_TEST_UNITS.banner,
        native: env.ADMOB_ANDROID_NATIVE_UNIT_ID || ADMOB_TEST_UNITS.native,
        rewarded: env.ADMOB_ANDROID_REWARDED_UNIT_ID || ADMOB_TEST_UNITS.rewarded,
      },
    },
  });
  const adRewards = new AdRewardService({
    credits: AdCredit,
    keys: adapters.admobKeys ?? new GoogleAdMobKeys(),
    enabled: env.ADS_REWARDED_ENABLED,
    userExists: async (userId) => (await User.exists({ _id: new Types.ObjectId(userId) })) !== null,
    logger,
    ...(adapters.clock ? { now: adapters.clock } : {}),
  });

  const hasher = new PasswordHasher({
    memoryCostKiB: env.PASSWORD_HASH_MEMORY_KIB,
    timeCost: env.PASSWORD_HASH_TIME_COST,
  });
  const auth = new AuthService({
    users: User,
    hasher,
    tokens,
    sessions,
    codes: new AuthCodeService(AuthCode, deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'auth-codes')),
    consents,
    profiles,
    outbox: adapters.outbox,
    throttle: adapters.throttle,
    google: adapters.google ?? new JoseGoogleVerifier(env.GOOGLE_OAUTH_CLIENT_IDS),
    transaction,
    throttleKey: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'login-throttle'),
    codeTtlMinutes: DEFAULT_AUTH_CODE_CONFIG.ttlMinutes,
    logger,
    entitlementSummary: async (userId) => summaryOf(await entitlements.entitlementFor(userId)),
    deletionScheduledFor: async (userId) =>
      (
        await AccountDeletion.findOne(
          { userId: new Types.ObjectId(userId) },
          { scheduledFor: 1 },
        ).lean<{ scheduledFor: Date }>()
      )?.scheduledFor ?? null,
    onActivity: (userId) => analytics.recordActivity(userId),
  });

  // ----- Privacy (Phase 8): data export and account erasure (DPDP) ----------------------------
  const oid = (userId: string) => new Types.ObjectId(userId);
  const byUser =
    (...models: Model<object>[]) =>
    async (userId: string) => {
      for (const model of models) await model.deleteMany({ userId: oid(userId) });
    };
  const m = (model: unknown) => model as Model<object>;
  /** Every collection with a user id is emptied here (test/integration/privacy.test.ts checks). */
  const erasure: ErasureStep[] = [
    { name: 'sessions', collections: ['sessions'], run: byUser(m(Session)) },
    {
      name: 'coach',
      collections: ['coach_messages', 'coach_conversations', 'coach_proposals', 'coach_memories'],
      run: (id) => coach.deleteForUser(id),
    },
    { name: 'ai', collections: ['ai_jobs', 'ai_usage'], run: byUser(m(AiJob), m(AiUsage)) },
    {
      name: 'workout plans',
      collections: ['workout_plans'],
      run: (id) => workoutPlans.deleteForUser(id),
    },
    {
      name: 'workout sessions',
      collections: ['workout_sessions', 'personal_records'],
      run: (id) => workoutSessions.deleteForUser(id),
    },
    { name: 'meal plans', collections: ['meal_plans'], run: (id) => mealPlans.deleteForUser(id) },
    {
      name: 'food log',
      collections: ['food_log_entries', 'water_entries'],
      run: (id) => foodLogs.deleteForUser(id),
    },
    {
      name: 'progress logs',
      collections: ['body_metrics', 'sleep_logs', 'step_logs'],
      run: (id) => progressLogs.deleteForUser(id),
    },
    { name: 'badges', collections: ['user_achievements'], run: (id) => progress.deleteForUser(id) },
    {
      name: 'weekly reports',
      collections: ['weekly_reports'],
      run: (id) => weeklyReports.deleteForUser(id),
    },
    {
      name: 'notifications',
      collections: ['notifications', 'notification_preferences', 'push_tokens'],
      run: (id) => notifications.deleteForUser(id),
    },
    {
      // Payment records are kept for accounting but unlinked from the person (see billing).
      name: 'billing',
      collections: [
        'subscriptions',
        'payments',
        'entitlement_grants',
        'billing_customers',
        'ad_credits',
      ],
      run: async (id) => {
        await billing.eraseForUser(id);
        await AdCredit.deleteMany({ userId: oid(id) });
      },
    },
    { name: 'targets', collections: ['targets'], run: byUser(m(TargetsRecord)) },
    { name: 'health', collections: ['health_profiles'], run: (id) => health.deleteForUser(id) },
    { name: 'profile', collections: ['profiles'], run: byUser(m(Profile)) },
    { name: 'consents', collections: ['consents'], run: byUser(m(Consent)) },
    { name: 'auth codes', collections: ['auth_codes'], run: byUser(m(AuthCode)) },
    {
      name: 'idempotency keys',
      collections: ['idempotency_keys'],
      run: async (id) => {
        await IdempotencyRecord.deleteMany({ userId: id });
      },
    },
    { name: 'deletion links', collections: ['deletion_link_tokens'], run: byUser(m(DeletionLink)) },
    {
      name: 'support',
      collections: ['support_tickets', 'feedback'],
      run: byUser(m(SupportTicket), m(Feedback)),
    },
    { name: 'activity days', collections: ['activity_days'], run: byUser(m(ActivityDay)) },
    {
      name: 'staff security',
      collections: ['staff_security', 'admin_sessions'],
      run: byUser(m(StaffSecurity), m(AdminSession)),
    },
    // Crypto-shredding last: anything encrypted that survives anywhere (backups) is unreadable.
    { name: 'encryption key', collections: ['user_keys'], run: (id) => cipher.destroyKey(id) },
  ];
  const sessionView = (d: Record<string, unknown>) => {
    const { device, userAgent, createdAt, lastUsedAt, expiresAt, revokedAt, revokeReason } = d;
    return { device, userAgent, createdAt, lastUsedAt, expiresAt, revokedAt, revokeReason };
  };
  const section = (
    key: string,
    collection: string,
    model: unknown,
    view?: ExportSection['view'],
  ): ExportSection => ({ key, collection, model: m(model), ...(view ? { view } : {}) });
  const exportSections: ExportSection[] = [
    section('sessions', 'sessions', Session, sessionView),
    section('profile', 'profiles', Profile),
    section('consents', 'consents', Consent),
    section('targets', 'targets', TargetsRecord),
    section('workoutPlans', 'workout_plans', WorkoutPlan),
    section('workoutSessions', 'workout_sessions', WorkoutSession),
    section('personalRecords', 'personal_records', PersonalRecord),
    section('mealPlans', 'meal_plans', MealPlan),
    section('foodLog', 'food_log_entries', FoodLogEntry),
    section('water', 'water_entries', WaterEntry),
    section('bodyMetrics', 'body_metrics', BodyMetric),
    section('sleep', 'sleep_logs', SleepLog),
    section('steps', 'step_logs', StepLog),
    section('badges', 'user_achievements', UserAchievement),
    section('weeklyReports', 'weekly_reports', WeeklyReport),
    section('notificationPreferences', 'notification_preferences', NotificationPreferences),
    section('notifications', 'notifications', Notification),
    section('pushTokens', 'push_tokens', PushToken, (d) => ({
      ...(clean(d) as object),
      token: typeof d.token === 'string' ? maskToken(d.token) : null,
    })),
    section('coachConversations', 'coach_conversations', CoachConversation),
    section('coachMessages', 'coach_messages', CoachMessage),
    section('coachMemories', 'coach_memories', CoachMemory),
    section('coachProposals', 'coach_proposals', CoachProposal),
    section('aiJobs', 'ai_jobs', AiJob),
    section('aiUsage', 'ai_usage', AiUsage),
    section('subscriptions', 'subscriptions', Subscription, (d) => {
      const {
        purchaseToken: _token,
        subjectHash: _hash,
        ...rest
      } = clean(d) as Record<string, unknown>;
      return rest;
    }),
    section('payments', 'payments', Payment),
    section('premiumGrants', 'entitlement_grants', EntitlementGrant),
    section('adCredits', 'ad_credits', AdCredit),
    section('supportTickets', 'support_tickets', SupportTicket, (d) => {
      const msgs = Array.isArray(d.messages)
        ? (d.messages as { author: string; body: string; internal?: boolean; at: Date }[])
        : [];
      const { messages: _m, assigneeId: _a, ...rest } = clean(d) as Record<string, unknown>;
      return {
        ...rest,
        messages: msgs
          .filter((x) => !x.internal)
          .map((x) => ({ author: x.author, body: x.body, at: x.at })),
      };
    }),
    section('feedback', 'feedback', Feedback),
    section('activeDays', 'activity_days', ActivityDay),
  ];
  const privacy = new PrivacyService({
    users: User,
    deletions: AccountDeletion,
    links: DeletionLink,
    records: DeletionRecord,
    audit: PrivacyAudit,
    auth,
    sessions,
    outbox: adapters.outbox,
    transaction,
    exporter: new DataExporter({ sections: exportSections, health, consents }),
    erasure,
    pepper: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'privacy-subject'),
    linkKey: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'deletion-links'),
    webBaseUrl: env.WEB_BASE_URL,
    onDeletionScheduled: (userId) => billing.onDeletionScheduled(userId),
    logger,
    ...(adapters.clock ? { now: adapters.clock } : {}),
  });

  // ----- Admin core (Phase 10) -------------------------------------------------------------
  const admin = buildAdminServices({
    masterKey: env.DATA_ENCRYPTION_MASTER_KEY,
    adminBaseUrl: env.ADMIN_BASE_URL,
    webBaseUrl: env.WEB_BASE_URL,
    config: adminConfig,
    analytics,
    sessions,
    tokens,
    hasher,
    throttle: adapters.throttle,
    cipher,
    consents,
    profiles,
    outbox: adapters.outbox,
    transaction,
    entitlements,
    privacy,
    billing,
    notifications,
    aiService: ai,
    aiBudget,
    aiConfigured: () => ai.configured,
    activityCollections: {
      foodLogEntries: FoodLogEntry,
      waterEntries: WaterEntry,
      workoutSessions: WorkoutSession,
      bodyMetrics: BodyMetric,
      sleepLogs: SleepLog,
      stepLogs: StepLog,
      coachMessages: CoachMessage,
      mealPlans: MealPlan,
      workoutPlans: WorkoutPlan,
      supportTickets: SupportTicket,
    },
    ...(adapters.campaignJobs
      ? { enqueueCampaign: adapters.campaignJobs.enqueue.bind(adapters.campaignJobs) }
      : {
          enqueueCampaign: (id: string) => {
            setImmediate(() => {
              void admin.campaigns.send(id).catch(() => undefined);
            });
            return Promise.resolve();
          },
        }),
    logger,
    ...(adapters.clock ? { now: adapters.clock } : {}),
  });

  // ----- Content CMS (Phase 10) -------------------------------------------------------------
  const legal = new LegalDocuments();
  const cms = new CmsService({
    revisions: ContentRevision,
    versions: ContentVersion,
    adapters: buildAdapters({
      exercises: Exercise,
      foods: Food,
      recipes: Recipe,
      achievements: Achievement,
    }),
    transaction: mongooseTransaction,
    audit: adapters.contentAudit ?? contentAuditFrom(admin.audit),
    revalidator:
      adapters.webRevalidator ??
      (env.WEB_REVALIDATE_URL && env.WEB_REVALIDATE_SECRET
        ? new HttpWebRevalidator({
            url: env.WEB_REVALIDATE_URL,
            secret: env.WEB_REVALIDATE_SECRET,
            logger,
          })
        : NoopRevalidator),
    onLiveChange: (type) => {
      if (type === 'exercises') exercises.invalidate();
      if (type === 'foods' || type === 'recipes') foods.invalidate();
    },
    legal,
    logger,
    ...(adapters.clock ? { now: adapters.clock } : {}),
  });

  return {
    auth,
    sessions,
    consents,
    profiles,
    health,
    targets,
    exercises,
    training,
    workoutPlans,
    workoutSessions,
    workoutSchedule,
    foods,
    diet,
    mealPlans,
    foodLogs,
    ai,
    aiQuota,
    planGeneration,
    coach,
    coachProposals,
    coachMemories,
    progressLogs,
    progress,
    notifications,
    weeklyReports,
    reminders,
    dashboard,
    privacy,
    entitlements,
    billing,
    ads,
    adRewards,
    legal,
    cms,
    admin,
    requireAuth: requireAuth(tokens, adapters.revocations),
    hashIp: ipHasher(deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'ip-hash')),
    registerLimitPerHour: env.AUTH_REGISTER_LIMIT_PER_HOUR,
    logger,
  };
}
