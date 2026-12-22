import { Router } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { validateRequest } from '../../core/http/validate.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { TimezoneSchema } from '../auth/auth.schemas.js';
import type { AuthService } from '../auth/auth.service.js';
import { MeResponse } from './user.view.js';

const UpdateMeRequest = z
  .object({
    locale: z.enum(['en', 'hi']).optional(),
    timezone: TimezoneSchema.optional(),
    units: z.enum(['metric', 'imperial']).optional(),
  })
  .strict()
  .meta({
    id: 'UpdateMeRequest',
    example: { locale: 'hi', timezone: 'Asia/Kolkata', units: 'metric' },
  });

export function meRouter(deps: { auth: AuthService; requireAuth: AuthGuard }): Router {
  const router = Router();
  router.use('/me', noStore, deps.requireAuth);

  router.get('/me', async (req, res) => {
    res.json(await deps.auth.me(authOf(req).userId));
  });

  router.patch('/me', async (req, res) => {
    const { body } = validateRequest(req, { body: UpdateMeRequest });
    res.json(await deps.auth.updatePreferences(authOf(req).userId, body));
  });

  return router;
}

export function registerMeOpenApi(registry: ApiRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/v1/me',
    tags: ['Account'],
    security: secured,
    summary: 'The signed-in user, with onboarding progress',
    responses: {
      200: { description: 'Current user', ...jsonContent(MeResponse) },
      401: problemResponse('Not signed in'),
    },
  });
  registry.registerPath({
    method: 'patch',
    path: '/v1/me',
    tags: ['Account'],
    security: secured,
    summary: 'Update language, time zone or units',
    request: { body: { required: true, ...jsonContent(UpdateMeRequest) } },
    responses: {
      200: { description: 'Updated user', ...jsonContent(MeResponse) },
      400: problemResponse('VALIDATION_FAILED'),
      401: problemResponse('Not signed in'),
    },
  });
}
