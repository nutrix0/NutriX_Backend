import { Router } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import { resolveLocale } from '../../core/http/locale.js';
import { validateRequest } from '../../core/http/validate.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import type { CoachMemoryService } from './coach-memory.service.js';
import type { CoachProposalService } from './coach-proposals.service.js';
import {
  CoachReplySchema,
  ConversationListSchema,
  ConversationSchema,
  CreateConversationBody,
  IdParams,
  MemoryListSchema,
  MessageListSchema,
  PageQuery,
  ProposalDecisionSchema,
  ProposalListQuery,
  ProposalListSchema,
  SendMessageBody,
} from './coach.schemas.js';
import type { CoachReply, CoachService } from './coach.service.js';

export interface CoachRouterDeps {
  coach: CoachService;
  proposals: CoachProposalService;
  memories: CoachMemoryService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
}

const KEY_FORMAT = /^[A-Za-z0-9_-]{8,100}$/;
const HEARTBEAT_MS = 15_000;

export function coachRouter(deps: CoachRouterDeps): Router {
  const router = Router();
  router.use('/coach', noStore, deps.requireAuth);
  const sendLimit = deps.limiter('coach-message', { limit: 20, windowMs: 60_000 });

  router.get('/coach/conversations', async (req, res) => {
    const { query } = validateRequest(req, { query: PageQuery });
    res.json(await deps.coach.listConversations(authOf(req).userId, query));
  });
  router.post('/coach/conversations', async (req, res) => {
    const { body } = validateRequest(req, { body: CreateConversationBody });
    res.status(201).json(await deps.coach.createConversation(authOf(req).userId, body));
  });
  router.get('/coach/conversations/:id/messages', async (req, res) => {
    const { params, query } = validateRequest(req, { params: IdParams, query: PageQuery });
    res.json(await deps.coach.listMessages(authOf(req).userId, params.id, query));
  });
  router.delete('/coach/conversations/:id', async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    await deps.coach.deleteConversation(authOf(req).userId, params.id);
    res.status(204).end();
  });

  router.post('/coach/conversations/:id/messages', sendLimit, async (req, res) => {
    const key = req.get('Idempotency-Key');
    if (!key || !KEY_FORMAT.test(key)) {
      throw new AppError(400, ErrorCode.IDEMPOTENCY_KEY_REQUIRED, {
        detail: 'Send an Idempotency-Key header (8–100 letters, digits, - or _).',
      });
    }
    const { params, body } = validateRequest(req, { params: IdParams, body: SendMessageBody });
    const json = req.accepts(['text/event-stream', 'application/json']) === 'application/json';
    // Every check (404, 409, 422, 503, 403, 429) happens here, before any byte is streamed.
    const turn = await deps.coach.startTurn(
      authOf(req).userId,
      params.id,
      body,
      key,
      resolveLocale(req),
    );

    if (json) {
      let reply: CoachReply | undefined;
      let failure: { detail: string } | undefined;
      for await (const ev of turn.events()) {
        if (ev.event === 'done') reply = ev.data;
        if (ev.event === 'error') failure = ev.data;
      }
      if (!reply) {
        throw new AppError(503, ErrorCode.AI_UNAVAILABLE, {
          detail: failure?.detail ?? 'The coach could not answer just now. Please try again.',
        });
      }
      if (reply.replayed) res.set('Idempotent-Replayed', 'true');
      res.status(200).json(reply);
      return;
    }

    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    try {
      for await (const ev of turn.events(controller.signal)) {
        if (controller.signal.aborted) break;
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
    } catch (err) {
      // Headers are sent: report in-band, then let the error handler log it.
      if (!controller.signal.aborted) {
        const data = {
          code: 'AI_UNAVAILABLE',
          reason: 'internal',
          detail: 'The coach could not answer just now. Please try again.',
          retryable: true,
        };
        res.write(`event: error\ndata: ${JSON.stringify(data)}\n\n`);
      }
      throw err;
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  });

  router.get('/coach/proposals', async (req, res) => {
    const { query } = validateRequest(req, { query: ProposalListQuery });
    res.json(await deps.proposals.list(authOf(req).userId, query.status));
  });
  router.post('/coach/proposals/:id/accept', async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    res.json(await deps.proposals.accept(authOf(req).userId, params.id, resolveLocale(req)));
  });
  router.post('/coach/proposals/:id/reject', async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    res.json(await deps.proposals.reject(authOf(req).userId, params.id));
  });

  router.get('/coach/memories', async (req, res) => {
    res.json(await deps.memories.list(authOf(req).userId));
  });
  router.delete('/coach/memories/:id', async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    await deps.memories.remove(authOf(req).userId, params.id);
    res.status(204).end();
  });
  router.delete('/coach/memories', async (req, res) => {
    await deps.memories.deleteForUser(authOf(req).userId);
    res.status(204).end();
  });
  return router;
}

export const SSE_DESCRIPTION = `Server-sent events (default; send \`Accept: application/json\` for one JSON reply instead). Each event is \`event: <name>\` plus one \`data:\` line of JSON:

- \`delta\` \`{ text }\`: reply text, in order. Append.
- \`tool\` \`{ id, name, ok }\`: the coach used a read-only tool (or \`propose_plan_change\`).
- \`proposal\` \`CoachProposal\`: a validated suggestion card (accept or reject it later).
- \`done\` \`CoachReply\`: the stored user message and reply, proposals, usage and remaining quota. Replace the streamed text with \`message.content\` (it differs after a refusal).
- \`error\` \`{ code: "AI_UNAVAILABLE", reason, detail, retryable }\`: the reply failed after the stream started. The message is marked \`failed\`; resend it with the same clientMessageId.

Lines starting with \`:\` are heartbeats. A safety-screened message gets one \`delta\` with the fixed response and \`done\` with \`safety\` set; no model is called.`;

export function registerCoachOpenApi(registry: ApiRegistry): void {
  const tags = ['Coach'];
  const unauthorized = problemResponse('Not signed in');
  const notFound = problemResponse('NOT_FOUND');

  registry.registerPath({
    method: 'get',
    path: '/v1/coach/conversations',
    tags,
    security: secured,
    summary: 'Your coach conversations, most recent first',
    request: { query: PageQuery },
    responses: {
      200: { description: 'Conversations', ...jsonContent(ConversationListSchema) },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/coach/conversations',
    tags,
    security: secured,
    summary: 'Start a conversation',
    request: { body: { content: { 'application/json': { schema: CreateConversationBody } } } },
    responses: {
      201: { description: 'Created', ...jsonContent(ConversationSchema) },
      400: problemResponse('VALIDATION_FAILED'),
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/coach/conversations/{id}/messages',
    tags,
    security: secured,
    summary: 'Messages of a conversation, newest first (cursor pages back in time)',
    request: { params: IdParams, query: PageQuery },
    responses: {
      200: { description: 'Messages', ...jsonContent(MessageListSchema) },
      401: unauthorized,
      404: notFound,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/coach/conversations/{id}',
    tags,
    security: secured,
    summary: 'Delete a conversation with its messages and suggestions (memories stay)',
    request: { params: IdParams },
    responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/coach/conversations/{id}/messages',
    tags,
    security: secured,
    summary: 'Send a message; the reply streams as server-sent events',
    description: SSE_DESCRIPTION,
    request: {
      params: IdParams,
      headers: z.object({
        'Idempotency-Key': z
          .string()
          .min(8)
          .max(100)
          .describe('Required. Retries reuse it with the same clientMessageId'),
      }),
      body: { content: { 'application/json': { schema: SendMessageBody } } },
    },
    responses: {
      200: {
        description:
          'The reply: an event stream (text/event-stream), or the finished CoachReply (application/json)',
        content: {
          'text/event-stream': {
            schema: z.string().describe('delta, tool, proposal, done, error'),
          },
          'application/json': { schema: CoachReplySchema },
        },
      },
      400: problemResponse('VALIDATION_FAILED or IDEMPOTENCY_KEY_REQUIRED'),
      401: unauthorized,
      403: problemResponse('CONSENT_REQUIRED: ai_processing consent not granted'),
      404: notFound,
      409: problemResponse('IDEMPOTENCY_IN_PROGRESS: this message is still being answered'),
      422: problemResponse('IDEMPOTENCY_KEY_REUSED: the id or key was used for another message'),
      429: problemResponse(
        'AI_QUOTA_EXCEEDED (Retry-After and AI-Quota-Reset headers) or RATE_LIMITED',
      ),
      503: problemResponse(
        'AI_UNAVAILABLE: no provider key on the server, or the daily budget is spent (Retry-After). Nothing is stored',
      ),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/coach/proposals',
    tags,
    security: secured,
    summary: 'Coach suggestions (newest 50); pending ones expire after 7 days',
    request: { query: ProposalListQuery },
    responses: {
      200: { description: 'Proposals', ...jsonContent(ProposalListSchema) },
      401: unauthorized,
    },
  });
  for (const action of ['accept', 'reject'] as const) {
    registry.registerPath({
      method: 'post',
      path: `/v1/coach/proposals/{id}/${action}`,
      tags,
      security: secured,
      summary:
        action === 'accept'
          ? 'Accept a suggestion: re-validated, then applied through the normal plan and profile services'
          : 'Reject a suggestion',
      request: { params: IdParams },
      responses: {
        200: { description: 'Decided', ...jsonContent(ProposalDecisionSchema) },
        401: unauthorized,
        404: notFound,
        409: problemResponse(
          action === 'accept'
            ? 'PROPOSAL_EXPIRED, PROPOSAL_STALE (no longer valid for the current plan; nothing changed) or CONFLICT (already decided)'
            : 'PROPOSAL_EXPIRED or CONFLICT (already decided)',
        ),
      },
    });
  }
  registry.registerPath({
    method: 'get',
    path: '/v1/coach/memories',
    tags,
    security: secured,
    summary: 'What the coach remembers about you (only with the ai_memory consent)',
    responses: {
      200: { description: 'Memories', ...jsonContent(MemoryListSchema) },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/coach/memories/{id}',
    tags,
    security: secured,
    summary: 'Forget one memory',
    request: { params: IdParams },
    responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/coach/memories',
    tags,
    security: secured,
    summary: 'Forget everything (withdrawing ai_memory consent does this too)',
    responses: { 204: { description: 'Deleted' }, 401: unauthorized },
  });
}
