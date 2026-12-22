import { Router } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { resolveLocale } from '../../core/http/locale.js';
import { validateRequest } from '../../core/http/validate.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { STEP_IDS, STEP_SCHEMAS, type StepId } from './onboarding.steps.js';
import type { ProfileService } from './profile.service.js';

const StepParams = z.object({ step: z.enum(STEP_IDS as [StepId, ...StepId[]]) });

/** Shape only; each section is validated by its step schema in the service. */
const UpdateProfileRequest = z
  .object(
    Object.fromEntries(STEP_IDS.map((id) => [id, STEP_SCHEMAS[id].optional()])) as {
      [K in StepId]: z.ZodOptional<(typeof STEP_SCHEMAS)[K]>;
    },
  )
  .partial()
  .strict()
  .meta({ id: 'UpdateProfileRequest' });

const OnboardingStateSchema = z
  .object({
    version: z.number().int(),
    completed: z.boolean(),
    completedAt: z.string().nullable(),
    nextStep: z.enum(STEP_IDS as [StepId, ...StepId[]]).nullable(),
    steps: z.array(
      z.object({
        id: z.string(),
        required: z.boolean(),
        completed: z.boolean(),
        title: z.string(),
        why: z.string().describe('Why NutriX asks (shown to the user)'),
      }),
    ),
    answers: UpdateProfileRequest,
  })
  .meta({ id: 'OnboardingState' });

export function profileRouter(deps: { profiles: ProfileService; requireAuth: AuthGuard }): Router {
  const router = Router();
  router.use(['/onboarding', '/profile'], noStore, deps.requireAuth);

  router.get('/onboarding', async (req, res) => {
    res.json(await deps.profiles.onboardingState(authOf(req).userId, resolveLocale(req)));
  });

  router.patch('/onboarding/steps/:step', async (req, res) => {
    const { params } = validateRequest(req, { params: StepParams });
    res.json(
      await deps.profiles.saveStep(
        authOf(req).userId,
        params.step,
        req.body as unknown,
        resolveLocale(req),
      ),
    );
  });

  router.post('/onboarding/complete', async (req, res) => {
    res.json(await deps.profiles.complete(authOf(req).userId, resolveLocale(req)));
  });

  router.get('/profile', async (req, res) => {
    res.json(await deps.profiles.getProfile(authOf(req).userId));
  });

  router.patch('/profile', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    // Unknown section names are rejected here; section contents are validated by the service.
    validateRequest(req, {
      body: z
        .object(Object.fromEntries(STEP_IDS.map((id) => [id, z.unknown()])))
        .partial()
        .strict(),
    });
    res.json(await deps.profiles.updateProfile(authOf(req).userId, body));
  });

  return router;
}

export function registerProfileOpenApi(registry: ApiRegistry): void {
  const tags = ['Onboarding & profile'];
  const unauthorized = problemResponse('Not signed in');
  registry.registerPath({
    method: 'get',
    path: '/v1/onboarding',
    tags,
    security: secured,
    summary: 'Onboarding steps, progress and saved answers (titles localised)',
    responses: {
      200: { description: 'State', ...jsonContent(OnboardingStateSchema) },
      401: unauthorized,
    },
  });
  for (const id of STEP_IDS) {
    registry.registerPath({
      method: 'patch',
      path: `/v1/onboarding/steps/${id}`,
      tags,
      security: secured,
      summary: `Save the "${id}" step`,
      request: { body: { required: true, ...jsonContent(STEP_SCHEMAS[id]) } },
      responses: {
        200: { description: 'Updated state', ...jsonContent(OnboardingStateSchema) },
        400: problemResponse('VALIDATION_FAILED'),
        401: unauthorized,
      },
    });
  }
  registry.registerPath({
    method: 'post',
    path: '/v1/onboarding/complete',
    tags,
    security: secured,
    summary: 'Finish onboarding once every required step is saved',
    responses: {
      200: { description: 'Completed', ...jsonContent(OnboardingStateSchema) },
      409: problemResponse('Required steps missing (ONBOARDING_INCOMPLETE)'),
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/profile',
    tags,
    security: secured,
    summary: 'Fitness profile',
    responses: {
      200: {
        description: 'Profile',
        ...jsonContent(
          UpdateProfileRequest.extend({
            onboarding: z.object({
              completed: z.boolean(),
              completedSteps: z.array(z.string()),
              nextStep: z.string().nullable(),
            }),
            updatedAt: z.string(),
          }),
        ),
      },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'patch',
    path: '/v1/profile',
    tags,
    security: secured,
    summary: 'Replace one or more profile sections',
    request: { body: { required: true, ...jsonContent(UpdateProfileRequest) } },
    responses: {
      200: { description: 'Updated profile' },
      400: problemResponse('VALIDATION_FAILED'),
      401: unauthorized,
    },
  });
}
