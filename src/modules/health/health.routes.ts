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
import type { HealthProfileService } from './health-profile.service.js';
import { HealthAnswers, QuestionnaireResponse, questionnaireFor } from './health.questionnaire.js';

const HealthProfileResponse = z
  .object({
    questionnaireVersion: z.number().int(),
    answers: HealthAnswers,
    riskLevel: z.enum(['unassessed', 'low', 'moderate', 'high', 'blocked']),
    answeredAt: z.string(),
  })
  .meta({ id: 'HealthProfile' });

export function healthProfileRouter(deps: {
  health: HealthProfileService;
  requireAuth: AuthGuard;
}): Router {
  const router = Router();

  router.get('/health-profile/questionnaire', (req, res) => {
    res
      .set('Cache-Control', 'public, max-age=3600')
      .set('Vary', 'Accept-Language')
      .json(questionnaireFor(resolveLocale(req)));
  });

  router.get('/health-profile', noStore, deps.requireAuth, async (req, res) => {
    const profile = await deps.health.get(authOf(req).userId);
    if (!profile) {
      res.status(204).end();
      return;
    }
    res.json(profile);
  });

  router.put('/health-profile', noStore, deps.requireAuth, async (req, res) => {
    const { body } = validateRequest(req, { body: HealthAnswers });
    res.json(await deps.health.save(authOf(req).userId, body));
  });

  return router;
}

export function registerHealthOpenApi(registry: ApiRegistry): void {
  const tags = ['Health profile'];
  registry.registerPath({
    method: 'get',
    path: '/v1/health-profile/questionnaire',
    tags,
    summary: 'Health and readiness questions (localised)',
    responses: { 200: { description: 'Questionnaire', ...jsonContent(QuestionnaireResponse) } },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/health-profile',
    tags,
    security: secured,
    summary: 'Your saved health answers (decrypted for you only)',
    responses: {
      200: { description: 'Saved answers', ...jsonContent(HealthProfileResponse) },
      204: { description: 'Not answered yet' },
      401: problemResponse('Not signed in'),
      403: problemResponse('health_data_processing consent not granted (CONSENT_REQUIRED)'),
    },
  });
  registry.registerPath({
    method: 'put',
    path: '/v1/health-profile',
    tags,
    security: secured,
    summary: 'Save health answers (encrypted at rest with a per-user key)',
    request: { body: { required: true, ...jsonContent(HealthAnswers) } },
    responses: {
      200: { description: 'Saved', ...jsonContent(HealthProfileResponse) },
      400: problemResponse('VALIDATION_FAILED'),
      401: problemResponse('Not signed in'),
      403: problemResponse('CONSENT_REQUIRED'),
    },
  });
}
