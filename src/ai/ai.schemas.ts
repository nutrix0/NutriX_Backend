import { z } from 'zod';
import { ObjectIdString } from '../modules/workouts/workout.schemas.js';
import { AI_JOB_KINDS, AI_JOB_STAGES, AI_JOB_STATUSES } from './generation/ai-job.model.js';
import { FALLBACK_REASONS } from './generation/provenance.js';
import { AI_TIERS } from './quota.js';
import { AI_FEATURES } from './types.js';

export const AiJobParams = z.object({ id: ObjectIdString });

export const AiQuotaSchema = z
  .object({
    feature: z.enum(AI_FEATURES),
    period: z.enum(['day', 'week', 'month']),
    limit: z.number().int(),
    used: z.number().int(),
    remaining: z.number().int(),
    resetAt: z.iso.datetime().describe('Start of the next window (UTC)'),
  })
  .meta({ id: 'AiQuota' });

export const AiStatusSchema = z
  .object({
    enabled: z.boolean().describe('Whether AI features can be used right now'),
    reason: z
      .enum(['not_configured', 'budget_exhausted'])
      .nullable()
      .describe(
        'Why AI is off: not_configured (no provider key on the server) or budget_exhausted (daily spend cap reached; resets at midnight UTC)',
      ),
    tier: z.enum(AI_TIERS),
    quotas: z.array(AiQuotaSchema),
  })
  .meta({
    id: 'AiStatus',
    example: {
      enabled: false,
      reason: 'not_configured',
      tier: 'free',
      quotas: [
        {
          feature: 'coach_chat',
          period: 'day',
          limit: 10,
          used: 0,
          remaining: 10,
          resetAt: '2026-12-24T00:00:00.000Z',
        },
      ],
    },
  });

export const AiJobSchema = z
  .object({
    id: z.string(),
    kind: z.enum(AI_JOB_KINDS),
    status: z.enum(AI_JOB_STATUSES),
    stage: z.enum(AI_JOB_STAGES),
    progress: z.number().int().min(0).max(100),
    result: z
      .object({
        planId: z
          .string()
          .describe('The new active plan (GET /v1/meal-plans/{id} or /v1/workout-plans/{id})'),
        mode: z.enum(['ai', 'template']),
        model: z.string().nullable(),
        promptVersion: z.string().nullable(),
        fallbackReason: z
          .enum(FALLBACK_REASONS)
          .nullable()
          .describe(
            'Set when the standard (template) plan was used instead of an AI plan; show it to the user',
          ),
        attempts: z.number().int().describe('Model calls made'),
      })
      .nullable(),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable(),
  })
  .meta({
    id: 'AiJob',
    example: {
      id: '6763f1c2a1b2c3d4e5f60718',
      kind: 'meal_plan',
      status: 'succeeded',
      stage: 'done',
      progress: 100,
      result: {
        planId: '6763f1c2a1b2c3d4e5f60719',
        mode: 'template',
        model: null,
        promptVersion: null,
        fallbackReason: 'ai_unavailable',
        attempts: 0,
      },
      error: null,
      createdAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:00:00.400Z',
      finishedAt: '2026-12-23T10:00:00.400Z',
    },
  });
