import { Router, type Request } from 'express';
import { z } from 'zod';
import { clientInfo, noStore } from '../../core/http/context.js';
import { validateRequest } from '../../core/http/validate.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { CONSENT_PURPOSES } from './consent.model.js';
import type { ConsentService } from './consent.service.js';

const ConsentStateSchema = z
  .object({
    purpose: z.enum(CONSENT_PURPOSES),
    granted: z.boolean(),
    noticeVersion: z.string().nullable(),
    currentNoticeVersion: z.string(),
    needsReconsent: z.boolean(),
    updatedAt: z.string().nullable(),
    required: z.boolean(),
  })
  .meta({ id: 'ConsentState' });

const PurposeParams = z.object({ purpose: z.enum(CONSENT_PURPOSES) });

const UpdateConsentRequest = z
  .object({
    granted: z.boolean(),
    noticeVersion: z.string().min(1).max(64).describe('Version of the notice the user was shown'),
    channel: z.enum(['android', 'ios', 'web', 'unknown']).default('unknown'),
  })
  .strict()
  .meta({
    id: 'UpdateConsentRequest',
    example: { granted: true, noticeVersion: '2026-12-22-draft', channel: 'web' },
  });

type ConsentState = Awaited<ReturnType<ConsentService['current']>>[number];
const view = (s: ConsentState) => ({ ...s, updatedAt: s.updatedAt?.toISOString() ?? null });

export function consentRouter(deps: {
  consents: ConsentService;
  requireAuth: AuthGuard;
  hashIp: (req: Request) => string | undefined;
}): Router {
  const router = Router();
  router.use('/privacy', noStore, deps.requireAuth);

  router.get('/privacy/consents', async (req, res) => {
    const states = await deps.consents.current(authOf(req).userId);
    res.json({ consents: states.map(view) });
  });

  router.put('/privacy/consents/:purpose', async (req, res) => {
    const { params, body } = validateRequest(req, {
      params: PurposeParams,
      body: UpdateConsentRequest,
    });
    const info = clientInfo(req, deps.hashIp);
    const state = await deps.consents.update(
      authOf(req).userId,
      params.purpose,
      body.granted,
      body.noticeVersion,
      {
        locale: info.locale,
        channel: body.channel,
        ipHash: info.ipHash,
      },
    );
    res.json(view(state));
  });

  return router;
}

export function registerConsentOpenApi(registry: ApiRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/v1/privacy/consents',
    tags: ['Privacy & consent'],
    security: secured,
    summary: 'Current state of every consent purpose',
    responses: {
      200: {
        description: 'Consent states',
        ...jsonContent(z.object({ consents: z.array(ConsentStateSchema) })),
      },
      401: problemResponse('Not signed in'),
    },
  });
  registry.registerPath({
    method: 'put',
    path: '/v1/privacy/consents/{purpose}',
    tags: ['Privacy & consent'],
    security: secured,
    summary: 'Grant or withdraw one consent',
    description:
      'Withdrawing health_data_processing deletes the stored health questionnaire. Terms and privacy_notice cannot be withdrawn (delete the account instead).',
    request: {
      params: PurposeParams,
      body: { required: true, ...jsonContent(UpdateConsentRequest) },
    },
    responses: {
      200: { description: 'New state', ...jsonContent(ConsentStateSchema) },
      400: problemResponse('VALIDATION_FAILED'),
      401: problemResponse('Not signed in'),
      409: problemResponse('NOTICE_VERSION_MISMATCH or CONSENT_NOT_WITHDRAWABLE'),
    },
  });
}
