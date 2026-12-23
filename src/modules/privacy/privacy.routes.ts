import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { validateRequest } from '../../core/http/validate.js';
import type { Logger } from '../../core/logger.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { EmailSchema } from '../auth/auth.schemas.js';
import {
  DELETION_GRACE_DAYS,
  DELETION_LINK_TTL_HOURS,
  EXPORTS_PER_DAY,
  type PrivacyContext,
  type PrivacyService,
} from './privacy.service.js';

const DeletionStatusResponse = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('none') }),
    z.object({
      status: z.literal('scheduled'),
      requestedAt: z.string(),
      scheduledFor: z.string().describe('When the account and all its data are erased'),
    }),
  ])
  .meta({
    id: 'DeletionStatus',
    example: {
      status: 'scheduled',
      requestedAt: '2026-12-23T10:00:00.000Z',
      scheduledFor: '2027-01-22T10:00:00.000Z',
    },
  });

const RequestDeletionBody = z
  .object({
    password: z.string().min(1).max(256).optional(),
    code: z
      .string()
      .regex(/^\d{6}$/, 'must be the 6-digit code from the email')
      .optional(),
  })
  .strict()
  .meta({
    id: 'RequestDeletion',
    description:
      'Accounts with a password send `password`; Google-only accounts send the emailed `code` (POST /v1/privacy/deletion/code).',
    example: { password: 'correct horse battery' },
  });

const DeletionCodeResponse = z.object({ expiresAt: z.string() }).meta({ id: 'DeletionCodeSent' });

const PublicDeletionRequest = z
  .object({ email: EmailSchema })
  .strict()
  .meta({ id: 'PublicDeletionRequest', example: { email: 'asha@example.com' } });

const PublicDeletionConfirm = z
  .object({
    token: z
      .string()
      .min(20)
      .max(200)
      .regex(/^[A-Za-z0-9_-]+$/, 'malformed link'),
  })
  .strict()
  .meta({ id: 'PublicDeletionConfirm' });

const AcceptedResponse = z
  .object({ status: z.literal('accepted') })
  .meta({ id: 'DeletionRequestAccepted' });

const PLATFORMS = ['android', 'ios', 'web'] as const;

export interface PrivacyRouterDeps {
  privacy: PrivacyService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  hashIp: (req: Request) => string | undefined;
  logger: Logger;
}

const HOUR = 3_600_000;

/** Writes one chunk, waiting for the socket to drain when its buffer is full. */
function writer(res: Response) {
  return (chunk: string) =>
    new Promise<void>((resolve, reject) => {
      if (res.destroyed) {
        reject(new Error('client went away'));
        return;
      }
      if (res.write(chunk)) {
        resolve();
        return;
      }
      const onDrain = () => {
        res.off('close', onClose);
        resolve();
      };
      const onClose = () => {
        res.off('drain', onDrain);
        reject(new Error('client went away'));
      };
      res.once('drain', onDrain);
      res.once('close', onClose);
    });
}

export function privacyRouter(deps: PrivacyRouterDeps): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const ctx = (req: Request): PrivacyContext => {
    const platform = req.get('x-client-platform')?.toLowerCase();
    return {
      channel: PLATFORMS.find((p) => p === platform) ?? 'unknown',
      ipHash: deps.hashIp(req),
    };
  };
  const exportLimit = deps.limiter('privacy-export', { limit: 20, windowMs: HOUR });
  const deletionLimit = deps.limiter('privacy-deletion', { limit: 10, windowMs: 15 * 60_000 });
  const publicLimit = deps.limiter('public-deletion-requests', { limit: 5, windowMs: HOUR });
  const confirmLimit = deps.limiter('public-deletion-confirm', { limit: 20, windowMs: HOUR });

  router.get('/privacy/export', ...auth, exportLimit, async (req, res) => {
    const job = await deps.privacy.beginExport(authOf(req).userId, ctx(req));
    res.status(200).type('application/json; charset=utf-8').attachment(job.filename);
    try {
      await job.write(writer(res));
      res.end();
    } catch (err) {
      // Headers are gone, so no problem+json: cut the response so the file is visibly broken.
      deps.logger.error({ err }, 'data export failed mid-stream');
      res.destroy();
    }
  });

  router.get('/privacy/deletion', ...auth, async (req, res) => {
    res.json(await deps.privacy.deletionStatus(authOf(req).userId));
  });

  router.post('/privacy/deletion/code', ...auth, deletionLimit, async (req, res) => {
    res.status(202).json(await deps.privacy.sendDeletionCode(authOf(req).userId));
  });

  router.post('/privacy/deletion', ...auth, deletionLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: RequestDeletionBody });
    res.status(202).json(await deps.privacy.requestDeletion(authOf(req).userId, body, ctx(req)));
  });

  router.delete('/privacy/deletion', ...auth, async (req, res) => {
    res.json(await deps.privacy.cancelDeletion(authOf(req).userId, ctx(req)));
  });

  // ----- Public: for people without the app (Google Play's account-deletion URL) -----
  router.post('/public/deletion-requests', noStore, publicLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: PublicDeletionRequest });
    try {
      await deps.privacy.requestDeletionLink(body.email, ctx(req));
    } catch (err) {
      // Same answer either way: never reveal whether the address has an account.
      deps.logger.error({ err }, 'deletion link request failed');
    }
    res.status(202).json({ status: 'accepted' });
  });

  router.post('/public/deletion-requests/confirm', noStore, confirmLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: PublicDeletionConfirm });
    res.status(202).json(await deps.privacy.confirmDeletionLink(body.token, ctx(req)));
  });

  return router;
}

export function registerPrivacyOpenApi(registry: ApiRegistry): void {
  const tags = ['Privacy'];
  const unauthorized = problemResponse('Not signed in');
  const limited = problemResponse('RATE_LIMITED');
  const invalid = problemResponse('VALIDATION_FAILED');
  const platformHeader = z.object({
    'x-client-platform': z
      .enum(PLATFORMS)
      .optional()
      .describe('Where the request comes from, for the audit trail'),
  });

  registry.registerPath({
    method: 'get',
    path: '/v1/privacy/export',
    tags,
    security: secured,
    summary: `Download all your data as one JSON file (${EXPORTS_PER_DAY} a day)`,
    description:
      'Account, profile, health answers (decrypted, if health consent is granted), targets, consents, workouts, meals, progress logs, badges, notifications, coach chats and memories, and AI usage. Streamed as an attachment named nutrix-export-YYYY-MM-DD.json. Sections listed under `excluded` are left out on purpose, with the reason.',
    request: { headers: platformHeader },
    responses: {
      200: {
        description: 'JSON attachment',
        content: {
          'application/json': {
            schema: z.object({
              schemaVersion: z.number().int(),
              generatedAt: z.string(),
              account: z.record(z.string(), z.unknown()),
            }),
          },
        },
      },
      401: unauthorized,
      429: limited,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/privacy/deletion',
    tags,
    security: secured,
    summary: 'Whether the account is scheduled for deletion, and when',
    responses: {
      200: { description: 'Deletion status', ...jsonContent(DeletionStatusResponse) },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/privacy/deletion/code',
    tags,
    security: secured,
    summary: 'Email a 6-digit confirmation code (accounts without a password only)',
    responses: {
      202: { description: 'Code sent', ...jsonContent(DeletionCodeResponse) },
      401: unauthorized,
      409: problemResponse('CONFLICT: the account has a password; confirm with it instead'),
      429: problemResponse('TOO_MANY_ATTEMPTS (resend cooldown) or RATE_LIMITED'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/privacy/deletion',
    tags,
    security: secured,
    summary: `Delete my account (after ${DELETION_GRACE_DAYS} days; cancellable until then)`,
    description: `Re-authenticates, schedules erasure for now + ${DELETION_GRACE_DAYS} days, signs out every device (including this one) and emails the date. Asking again while scheduled returns the existing schedule.`,
    request: {
      headers: platformHeader,
      body: { required: true, ...jsonContent(RequestDeletionBody) },
    },
    responses: {
      202: { description: 'Scheduled', ...jsonContent(DeletionStatusResponse) },
      400: problemResponse('INVALID_CREDENTIALS, INVALID_CODE or VALIDATION_FAILED'),
      401: unauthorized,
      429: problemResponse('TOO_MANY_ATTEMPTS (wrong passwords) or RATE_LIMITED'),
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/privacy/deletion',
    tags,
    security: secured,
    summary: 'Cancel a scheduled deletion',
    request: { headers: platformHeader },
    responses: {
      200: { description: 'Not scheduled any more', ...jsonContent(DeletionStatusResponse) },
      401: unauthorized,
      409: problemResponse('CONFLICT: erasure has already started'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/public/deletion-requests',
    tags,
    summary: 'Request account deletion by email, without the app',
    description: `Always 202, whether or not an account uses the address. If one does, it gets a single-use link to \${WEB_BASE_URL}/delete-account/confirm?token=…, valid for ${DELETION_LINK_TTL_HOURS} hours.`,
    request: { body: { required: true, ...jsonContent(PublicDeletionRequest) } },
    responses: {
      202: { description: 'Accepted', ...jsonContent(AcceptedResponse) },
      400: invalid,
      429: limited,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/public/deletion-requests/confirm',
    tags,
    summary: 'Confirm a deletion request from the emailed link',
    request: { body: { required: true, ...jsonContent(PublicDeletionConfirm) } },
    responses: {
      202: { description: 'Scheduled', ...jsonContent(DeletionStatusResponse) },
      400: problemResponse('INVALID_LINK or VALIDATION_FAILED'),
      429: limited,
    },
  });
}
