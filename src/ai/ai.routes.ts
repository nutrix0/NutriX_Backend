import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { noStore } from '../core/http/context.js';
import { idempotent } from '../core/http/idempotency.js';
import { validateRequest } from '../core/http/validate.js';
import type { LimiterFactory } from '../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../modules/auth/auth.middleware.js';
import { AiJobParams, AiJobSchema, AiStatusSchema } from './ai.schemas.js';
import type { PlanGenerationService } from './generation/plan-generation.service.js';

export interface AiRouterDeps {
  generation: PlanGenerationService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  idempotency?: RequestHandler;
}

export function aiRouter(deps: AiRouterDeps): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const idem =
    deps.idempotency ?? idempotent({ userOf: (req) => (req.auth ? req.auth.userId : undefined) });
  const generateLimit = deps.limiter('ai-generate', { limit: 10, windowMs: 60_000 });

  router.get('/ai/status', ...auth, async (req, res) => {
    res.json(await deps.generation.status(authOf(req).userId));
  });
  router.get('/ai/jobs/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: AiJobParams });
    res.json(await deps.generation.get(authOf(req).userId, params.id));
  });
  router.post('/meal-plans/generate', ...auth, generateLimit, idem, async (req, res) => {
    const job = await deps.generation.request(authOf(req).userId, 'meal_plan');
    res.status(202).set('Location', `/v1/ai/jobs/${job.id}`).json(job);
  });
  router.post('/workout-plans/generate', ...auth, generateLimit, idem, async (req, res) => {
    const job = await deps.generation.request(authOf(req).userId, 'workout_plan');
    res.status(202).set('Location', `/v1/ai/jobs/${job.id}`).json(job);
  });
  return router;
}

export function registerAiOpenApi(registry: ApiRegistry): void {
  const tags = ['AI'];
  const unauthorized = problemResponse('Not signed in');
  const idempotencyHeader = z.object({
    'Idempotency-Key': z
      .string()
      .min(8)
      .max(100)
      .describe('Retries with the same key replay the first response (the job as first created)'),
  });
  const generateResponses = (what: string) => ({
    202: {
      description: `${what} job accepted. Poll GET /v1/ai/jobs/{id} until status is succeeded or failed. When AI is unavailable the job is already succeeded with the standard plan (result.fallbackReason).`,
      ...jsonContent(AiJobSchema),
    },
    400: problemResponse('IDEMPOTENCY_KEY_REQUIRED'),
    401: unauthorized,
    403: problemResponse('CONSENT_REQUIRED: ai_processing consent not granted'),
    409: problemResponse('ONBOARDING_INCOMPLETE or IDEMPOTENCY_IN_PROGRESS'),
    422: problemResponse('IDEMPOTENCY_KEY_REUSED'),
    429: problemResponse(
      'AI_QUOTA_EXCEEDED (Retry-After and AI-Quota-Reset headers) or RATE_LIMITED',
    ),
    503: problemResponse('SERVICE_UNAVAILABLE'),
  });

  registry.registerPath({
    method: 'get',
    path: '/v1/ai/status',
    tags,
    security: secured,
    summary: 'Whether AI is available, and your AI allowances',
    responses: {
      200: { description: 'AI status', ...jsonContent(AiStatusSchema) },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/ai/jobs/{id}',
    tags,
    security: secured,
    summary: 'Status and result of a plan generation job',
    request: { params: AiJobParams },
    responses: {
      200: { description: 'Job', ...jsonContent(AiJobSchema) },
      401: unauthorized,
      404: problemResponse('NOT_FOUND'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/meal-plans/generate',
    tags: [...tags, 'Meal plans'],
    security: secured,
    summary: "Generate this week's meal plan with AI (asynchronous job)",
    request: { headers: idempotencyHeader },
    responses: generateResponses('Meal plan'),
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/workout-plans/generate',
    tags: [...tags, 'Workout plans'],
    security: secured,
    summary: 'Generate a workout plan with AI (asynchronous job)',
    request: { headers: idempotencyHeader },
    responses: generateResponses('Workout plan'),
  });
}
