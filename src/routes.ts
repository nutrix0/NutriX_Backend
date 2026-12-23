import { Router } from 'express';
import type { Model } from 'mongoose';
import { aiRouter, registerAiOpenApi } from './ai/ai.routes.js';
import type { Services } from './container.js';
import type { LimiterFactory } from './core/middleware/limiter-factory.js';
import {
  createRegistry,
  generateOpenApiDocument,
  registerBearerAuth,
  type ApiRegistry,
} from './core/openapi/registry.js';
import { adminRouter, registerAdminOpenApi } from './modules/admin/admin.routes.js';
import { registerSupportOpenApi, supportRouter } from './modules/admin/support.routes.js';
import { authRouter, registerAuthOpenApi } from './modules/auth/auth.routes.js';
import { billingRouter, registerBillingOpenApi } from './modules/billing/billing.routes.js';
import { cmsRouter, registerCmsOpenApi } from './modules/cms/cms.routes.js';
import { adminGuardFrom } from './modules/cms/guard.js';
import { coachRouter, registerCoachOpenApi } from './modules/coach/coach.routes.js';
import { consentRouter, registerConsentOpenApi } from './modules/consents/consent.routes.js';
import { healthProfileRouter, registerHealthOpenApi } from './modules/health/health.routes.js';
import { legalRouter, registerLegalOpenApi } from './modules/legal/legal.routes.js';
import { nutritionRouter, registerNutritionOpenApi } from './modules/nutrition/nutrition.routes.js';
import { privacyRouter, registerPrivacyOpenApi } from './modules/privacy/privacy.routes.js';
import { progressRouter, registerProgressOpenApi } from './modules/progress/progress.routes.js';
import { registerSitemapOpenApi, sitemapRouter } from './modules/public/sitemap.routes.js';
import { Exercise } from './modules/workouts/exercise.model.js';
import { Food, Recipe } from './modules/nutrition/food.model.js';
import { profileRouter, registerProfileOpenApi } from './modules/profile/profile.routes.js';
import { registerTargetsOpenApi, targetsRouter } from './modules/targets/targets.routes.js';
import { configRouter, registerSystemOpenApi } from './modules/system/system.routes.js';
import type { SystemConfigService } from './modules/system/system-config.service.js';
import { meRouter, registerMeOpenApi } from './modules/users/me.routes.js';
import { registerWorkoutOpenApi, workoutRouter } from './modules/workouts/workout.routes.js';

export interface V1Dependencies {
  systemConfig: SystemConfigService;
  services?: Services | undefined;
  limiter: LimiterFactory;
  openApi: { enabled: boolean; title: string; version: string };
}

/** Every module registers its OpenAPI paths here. Also used by `npm run openapi`. */
export function buildApiRegistry(): ApiRegistry {
  const registry = createRegistry();
  registerBearerAuth(registry);
  registerSystemOpenApi(registry);
  registerAuthOpenApi(registry);
  registerMeOpenApi(registry);
  registerLegalOpenApi(registry);
  registerConsentOpenApi(registry);
  registerProfileOpenApi(registry);
  registerHealthOpenApi(registry);
  registerTargetsOpenApi(registry);
  registerWorkoutOpenApi(registry);
  registerNutritionOpenApi(registry);
  registerProgressOpenApi(registry);
  registerAiOpenApi(registry);
  registerCoachOpenApi(registry);
  registerPrivacyOpenApi(registry);
  registerSitemapOpenApi(registry);
  registerBillingOpenApi(registry);
  registerCmsOpenApi(registry);
  registerAdminOpenApi(registry);
  registerSupportOpenApi(registry);
  return registry;
}

let cachedDocument: unknown;

export function openApiDocument(info: { title: string; version: string }): unknown {
  cachedDocument ??= generateOpenApiDocument(buildApiRegistry(), info);
  return cachedDocument;
}

export function buildV1Router(deps: V1Dependencies): Router {
  const router = Router();
  router.use(configRouter(deps.systemConfig));

  const s = deps.services;
  if (s) {
    router.use(legalRouter(s.legal));
    // Staff content management. adminGuardFrom is the single place to tighten staff access
    // (e.g. require an MFA-verified admin session) for every CMS route.
    router.use(
      cmsRouter({
        cms: s.cms,
        // Same bar as every other admin route: an MFA-verified, unexpired admin session.
        adminGuard: adminGuardFrom(s.requireAuth, [s.admin.staffAuth.guard(s.hashIp)]),
      }),
    );
    router.use(
      sitemapRouter({
        exercises: Exercise as unknown as Model<object>,
        foods: Food as unknown as Model<object>,
        recipes: Recipe as unknown as Model<object>,
      }),
    );
    router.use(
      authRouter({
        auth: s.auth,
        sessions: s.sessions,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
        hashIp: s.hashIp,
        registerLimitPerHour: s.registerLimitPerHour,
      }),
    );
    router.use(meRouter({ auth: s.auth, requireAuth: s.requireAuth }));
    // Staff dashboard API (/v1/admin/*, /v1/auth/mfa/*): TOTP sessions, permissions, audit.
    router.use(
      adminRouter({
        services: s.admin,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
        hashIp: s.hashIp,
      }),
    );
    router.use(
      supportRouter({
        support: s.admin.support,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
      }),
    );
    router.use(
      privacyRouter({
        privacy: s.privacy,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
        hashIp: s.hashIp,
        logger: s.logger,
      }),
    );
    router.use(
      billingRouter({
        billing: s.billing,
        ads: s.ads,
        rewards: s.adRewards,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
        logger: s.logger,
      }),
    );
    router.use(
      consentRouter({ consents: s.consents, requireAuth: s.requireAuth, hashIp: s.hashIp }),
    );
    router.use(profileRouter({ profiles: s.profiles, requireAuth: s.requireAuth }));
    router.use(healthProfileRouter({ health: s.health, requireAuth: s.requireAuth }));
    router.use(
      targetsRouter({ targets: s.targets, requireAuth: s.requireAuth, limiter: deps.limiter }),
    );
    // Before the workout and meal-plan routers: owns POST /workout-plans/generate and
    // /meal-plans/generate.
    router.use(
      aiRouter({ generation: s.planGeneration, requireAuth: s.requireAuth, limiter: deps.limiter }),
    );
    router.use(
      coachRouter({
        coach: s.coach,
        proposals: s.coachProposals,
        memories: s.coachMemories,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
      }),
    );
    router.use(
      workoutRouter({
        library: s.exercises,
        plans: s.workoutPlans,
        sessions: s.workoutSessions,
        schedule: s.workoutSchedule,
        context: s.training,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
        afterSync: (userId) => s.progress.evaluateQuietly(userId),
      }),
    );
    router.use(
      nutritionRouter({
        library: s.foods,
        plans: s.mealPlans,
        logs: s.foodLogs,
        context: s.diet,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
        afterSync: (userId) => s.progress.evaluateQuietly(userId),
      }),
    );
    router.use(
      progressRouter({
        logs: s.progressLogs,
        progress: s.progress,
        notifications: s.notifications,
        weeklyReports: s.weeklyReports,
        dashboard: s.dashboard,
        requireAuth: s.requireAuth,
        limiter: deps.limiter,
      }),
    );
  }

  if (deps.openApi.enabled) {
    router.get('/openapi.json', (_req, res) => {
      res.json(openApiDocument(deps.openApi));
    });
  }
  return router;
}
