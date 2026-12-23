import { Router } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { validateRequest } from '../../core/http/validate.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { TICKET_CATEGORIES, TICKET_STATUSES } from './admin.models.js';
import type { SupportService } from './support.service.js';

/** Signed-in users: support requests and in-app feedback. */

const Instant = z.iso.datetime({ offset: true });
const IdParams = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'must be an id') });

const CreateTicketBody = z
  .object({
    subject: z.string().trim().min(3).max(200),
    message: z.string().trim().min(1).max(5_000),
    category: z.enum(TICKET_CATEGORIES),
  })
  .meta({ id: 'CreateSupportTicket' });
const ReplyBody = z
  .object({ message: z.string().trim().min(1).max(5_000) })
  .meta({ id: 'SupportReply' });
const FeedbackBody = z
  .object({
    rating: z.number().int().min(1).max(5),
    message: z.string().trim().max(2_000).optional(),
    screen: z
      .string()
      .regex(/^[A-Za-z0-9_./-]{1,60}$/)
      .optional(),
    appVersion: z
      .string()
      .regex(/^[0-9A-Za-z.+-]{1,32}$/)
      .optional(),
    platform: z.enum(['android', 'ios', 'web']).optional(),
  })
  .meta({ id: 'FeedbackInput' });

const Ticket = z
  .object({
    id: z.string(),
    number: z.number().int(),
    subject: z.string(),
    category: z.enum(TICKET_CATEGORIES),
    status: z.enum(TICKET_STATUSES),
    lastMessageAt: Instant,
    awaitingReply: z.boolean().describe('true: waiting for NutriX support'),
    createdAt: Instant,
    messages: z.array(
      z.object({
        id: z.string(),
        author: z.enum(['user', 'staff']),
        body: z.string(),
        at: Instant,
      }),
    ),
  })
  .meta({ id: 'SupportTicket' });

export function supportRouter(deps: {
  support: SupportService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
}): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const writeLimit = deps.limiter('support-write', { limit: 20, windowMs: 3_600_000 });
  const feedbackLimit = deps.limiter('feedback', { limit: 10, windowMs: 3_600_000 });

  router.post('/support/tickets', ...auth, writeLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: CreateTicketBody });
    res.status(201).json(await deps.support.create(authOf(req).userId, body));
  });
  router.get('/support/tickets', ...auth, async (req, res) => {
    res.json(await deps.support.listMine(authOf(req).userId));
  });
  router.get('/support/tickets/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    res.json(await deps.support.getMine(authOf(req).userId, params.id));
  });
  router.post('/support/tickets/:id/messages', ...auth, writeLimit, async (req, res) => {
    const { params, body } = validateRequest(req, { params: IdParams, body: ReplyBody });
    res
      .status(201)
      .json(await deps.support.replyAsUser(authOf(req).userId, params.id, body.message));
  });
  router.post('/feedback', ...auth, feedbackLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: FeedbackBody });
    res.status(201).json(await deps.support.submitFeedback(authOf(req).userId, body));
  });
  return router;
}

export function registerSupportOpenApi(registry: ApiRegistry): void {
  const tags = ['Support'];
  const unauthorized = problemResponse('Not signed in');
  const limited = problemResponse('RATE_LIMITED');
  registry.registerPath({
    method: 'post',
    path: '/v1/support/tickets',
    tags,
    summary: 'Ask NutriX support for help',
    security: secured,
    request: { body: jsonContent(CreateTicketBody) },
    responses: {
      201: { description: 'Created', content: jsonContent(Ticket).content },
      400: problemResponse('VALIDATION_FAILED'),
      401: unauthorized,
      409: problemResponse('Too many open requests'),
      429: limited,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/support/tickets',
    tags,
    summary: 'My support requests (staff internal notes are never included)',
    security: secured,
    responses: {
      200: {
        description: 'Newest activity first',
        content: jsonContent(z.object({ items: z.array(Ticket) }).meta({ id: 'SupportTicketList' }))
          .content,
      },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/support/tickets/{id}',
    tags,
    summary: 'One of my support requests',
    security: secured,
    request: { params: IdParams },
    responses: {
      200: { description: 'OK', content: jsonContent(Ticket).content },
      401: unauthorized,
      404: problemResponse('Not found (or not yours)'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/support/tickets/{id}/messages',
    tags,
    summary: 'Reply on a support request (reopens it)',
    security: secured,
    request: { params: IdParams, body: jsonContent(ReplyBody) },
    responses: {
      201: { description: 'Added', content: jsonContent(Ticket).content },
      401: unauthorized,
      404: problemResponse('Not found (or not yours)'),
      409: problemResponse('The request is closed'),
      429: limited,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/feedback',
    tags,
    summary: 'Rate the app (1–5) with an optional comment',
    security: secured,
    request: { body: jsonContent(FeedbackBody) },
    responses: {
      201: {
        description: 'Thanks',
        content: jsonContent(
          z.object({ id: z.string(), createdAt: Instant }).meta({ id: 'FeedbackReceipt' }),
        ).content,
      },
      400: problemResponse('VALIDATION_FAILED'),
      401: unauthorized,
      429: limited,
    },
  });
}
