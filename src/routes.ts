import { Router } from 'express';
import { aiRouter, registerAiOpenApi } from './ai/ai.routes.js';
import type { Services } from './container.js';
import type { LimiterFactory } from './core/middleware/limiter-factory.js';
import {
  createRegistry,
  generateOpenApiDocument,
  registerBearerAuth,
  type ApiRegistry,
} from './core/openapi/registry.js';
import { authRouter, registerAuthOpenApi } from './modules/auth/auth.routes.js';
import { coachRouter, registerCoachOpenApi } from './modules/coach/coach.routes.js';
import { consentRouter, registerConsentOpenApi } from './modules/consents/consent.routes.js';
import { healthProfileRouter, registerHealthOpenApi } from './modules/health/health.routes.js';
import { legalRouter, registerLegalOpenApi } from './modules/legal/legal.routes.js';
import { nutritionRouter, registerNutritionOpenApi } from './modules/nutrition/nutrition.routes.js';
import { progressRouter, registerProgressOpenApi } from './modules/progress/progress.routes.js';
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
