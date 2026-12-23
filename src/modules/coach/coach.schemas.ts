import { z } from 'zod';
import { AiQuotaSchema } from '../../ai/ai.schemas.js';
import { SAFETY_CATEGORIES } from '../../engine/ai/safety-screen.js';
import { ObjectIdString } from '../workouts/workout.schemas.js';
import {
  MEMORY_KINDS,
  MESSAGE_ROLES,
  MESSAGE_STATUSES,
  PROPOSAL_KINDS,
  PROPOSAL_STATUSES,
  SAFETY_ACTIONS,
} from './coach.models.js';

export const IdParams = z.object({ id: ObjectIdString });

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(100).optional(),
});

export const ProposalListQuery = z.object({
  status: z.enum(PROPOSAL_STATUSES.filter((s) => s !== 'applying')).optional(),
});

export const CreateConversationBody = z
  .object({ title: z.string().trim().max(80).optional() })
  .strict()
  .meta({ id: 'CoachConversationCreate', example: { title: 'Protein ideas' } });

export const SendMessageBody = z
  .object({
    clientMessageId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,64}$/, '8–64 letters, digits, - or _')
      .describe('Client-generated id (e.g. a ULID); a retry with the same id replays the reply'),
    content: z.string().trim().min(1).max(2000),
  })
  .strict()
  .meta({
    id: 'CoachMessageSend',
    example: {
      clientMessageId: '01JFZ8Q4W3M2N6P0R8S1T5V7X9',
      content: 'Kal gym miss ho gaya, ab kya karun?',
    },
  });

export const ConversationSchema = z
  .object({
    id: z.string(),
    title: z.string().nullable().describe('From the first message unless given'),
    messageCount: z.number().int(),
    lastMessageAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'CoachConversation' });

export const ConversationListSchema = z
  .object({ items: z.array(ConversationSchema), nextCursor: z.string().nullable() })
  .meta({ id: 'CoachConversationList' });

export const MessageSchema = z
  .object({
    id: z.string(),
    conversationId: z.string(),
    role: z.enum(MESSAGE_ROLES),
    content: z.string(),
    status: z
      .enum(MESSAGE_STATUSES)
      .describe(
        'User messages: pending while answered, failed if the reply failed (resend to retry)',
      ),
    clientMessageId: z.string().nullable(),
    replyTo: z.string().nullable().describe('Replies: the user message they answer'),
    safety: z
      .object({ action: z.enum(SAFETY_ACTIONS), category: z.enum(SAFETY_CATEGORIES) })
      .nullable()
      .describe('Set when the safety screen answered with a fixed response (no model call)'),
    proposalIds: z.array(z.string()),
    note: z
      .enum(['refused', 'max_tokens', 'tool_limit', 'interrupted', 'empty'])
      .nullable()
      .describe('Why the reply is not (only) the model’s own complete answer'),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'CoachMessage' });

export const MessageListSchema = z
  .object({
    items: z.array(MessageSchema).describe('Newest first'),
    nextCursor: z.string().nullable().describe('Older messages'),
  })
  .meta({ id: 'CoachMessageList' });

export const ProposalSchema = z
  .object({
    id: z.string(),
    conversationId: z.string(),
    messageId: z.string().describe('The coach reply that made it'),
    kind: z.enum(PROPOSAL_KINDS),
    status: z.enum(PROPOSAL_STATUSES.filter((s) => s !== 'applying')),
    change: z
      .record(z.string(), z.unknown())
      .describe(
        'The validated change (targets: goal/targetWeightKg/activityLevel; meal_swap; exercise_swap)',
      ),
    preview: z
      .record(z.string(), z.unknown())
      .describe('Card content computed by the engines: before → after, new targets and deltas'),
    reason: z.string().describe('One sentence from the coach'),
    expiresAt: z.iso.datetime(),
    decidedAt: z.iso.datetime().nullable(),
    staleReason: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({
    id: 'CoachProposal',
    example: {
      id: '6769a1f0c2b4e8a1d0f3b2c1',
      conversationId: '6769a1f0c2b4e8a1d0f3b2c0',
      messageId: '6769a1f0c2b4e8a1d0f3b2c2',
      kind: 'meal_swap',
      status: 'pending',
      change: {
        kind: 'meal_swap',
        planId: '6769a1f0c2b4e8a1d0f3b2b9',
        date: '2026-12-24',
        slot: 'dinner',
        itemIndex: 0,
        fromItemId: '6769a1f0c2b4e8a1d0f3b2a1',
        newItemId: '6769a1f0c2b4e8a1d0f3b2a2',
      },
      preview: {
        date: '2026-12-24',
        slot: 'dinner',
        slotName: 'Dinner',
        from: { itemId: '6769a1f0c2b4e8a1d0f3b2a1', name: 'Aloo gobi' },
        to: {
          itemId: '6769a1f0c2b4e8a1d0f3b2a2',
          name: 'Palak paneer',
          kcalDeltaPct: 4.5,
          proteinDeltaG: 8.2,
        },
      },
      reason: 'Palak paneer adds protein to your dinner.',
      expiresAt: '2026-12-30T10:00:00.000Z',
      decidedAt: null,
      staleReason: null,
      createdAt: '2026-12-23T10:00:00.000Z',
    },
  });

export const ProposalListSchema = z
  .object({ items: z.array(ProposalSchema) })
  .meta({ id: 'CoachProposalList' });

export const ProposalDecisionSchema = z
  .object({
    proposal: ProposalSchema,
    result: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Accept only: { targets } (current targets), { mealPlan } or { workoutPlan } after the change',
      ),
  })
  .meta({ id: 'CoachProposalDecision' });

export const MemorySchema = z
  .object({
    id: z.string(),
    fact: z.string(),
    kind: z.enum(MEMORY_KINDS),
    sourceMessageId: z.string(),
    conversationId: z.string(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'CoachMemory' });

export const MemoryListSchema = z
  .object({
    enabled: z
      .boolean()
      .describe('Whether the ai_memory consent is granted (new memories are kept)'),
    items: z.array(MemorySchema),
  })
  .meta({ id: 'CoachMemoryList' });

export const CoachReplySchema = z
  .object({
    userMessage: MessageSchema,
    message: MessageSchema.describe('The coach reply as stored; replace any streamed text with it'),
    proposals: z.array(ProposalSchema),
    safety: z
      .object({
        action: z.enum(SAFETY_ACTIONS),
        category: z.enum(SAFETY_CATEGORIES),
        response: z.object({ en: z.string(), hi: z.string() }),
      })
      .nullable(),
    usage: z
      .object({
        calls: z.number().int(),
        inputTokens: z.number().int(),
        outputTokens: z.number().int(),
      })
      .nullable(),
    quota: AiQuotaSchema.nullable().describe(
      'The tightest coach_chat allowance after this message',
    ),
    replayed: z.boolean().describe('True when this is the stored reply to a retried message'),
  })
  .meta({ id: 'CoachReply' });
