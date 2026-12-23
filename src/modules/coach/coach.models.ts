import { Schema, model, type Model, type Types } from 'mongoose';
import { SAFETY_CATEGORIES, type SafetyCategory } from '../../engine/ai/safety-screen.js';

/**
 * Coach chat storage. Everything here belongs to one user and is removed by
 * `CoachService.deleteForUser`. Index names and options are mirrored by migration
 * 20261229000000-coach (checked by the integration tests).
 */

export const MESSAGE_ROLES = ['user', 'assistant'] as const;
export const MESSAGE_STATUSES = ['pending', 'complete', 'failed'] as const;
export const SAFETY_ACTIONS = ['escalate', 'refuse'] as const;
export const PROPOSAL_KINDS = ['targets', 'meal_swap', 'exercise_swap'] as const;
export const PROPOSAL_STATUSES = [
  'pending',
  'applying',
  'accepted',
  'rejected',
  'expired',
  'stale',
] as const;
export const MEMORY_KINDS = ['preference', 'routine', 'constraint', 'goal', 'other'] as const;

export type MessageRole = (typeof MESSAGE_ROLES)[number];
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** Proposals not acted on within this many days expire. */
export const PROPOSAL_TTL_DAYS = 7;
/** Expired or decided proposals are deleted this long after `expiresAt`. */
export const PROPOSAL_RETENTION_DAYS = 30;

// ----- Conversations --------------------------------------------------------------------------

const conversationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, default: null, maxlength: 80 },
    messageCount: { type: Number, required: true, default: 0, min: 0 },
    lastMessageAt: { type: Date, required: true },
  },
  { collection: 'coach_conversations', timestamps: true, versionKey: false },
);
conversationSchema.index({ userId: 1, lastMessageAt: -1, _id: -1 }, { name: 'user_recent' });

export interface CoachConversationDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  title: string | null;
  messageCount: number;
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export type CoachConversationModel = Model<CoachConversationDoc>;
export const CoachConversation = model(
  'CoachConversation',
  conversationSchema,
) as unknown as CoachConversationModel;

// ----- Messages -------------------------------------------------------------------------------

const messageSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'CoachConversation', required: true },
    role: { type: String, enum: MESSAGE_ROLES, required: true },
    content: { type: String, required: true, maxlength: 20_000 },
    status: { type: String, enum: MESSAGE_STATUSES, required: true },
    /** User messages: the client's id (retries with the same id replay the reply). */
    clientMessageId: { type: String },
    idempotencyKey: { type: String },
    /** User message → its reply; reply → the user message it answers. */
    replyId: Schema.Types.ObjectId,
    replyTo: Schema.Types.ObjectId,
    /** Set when the safety screen answered instead of the model (no model call was made). */
    safety: {
      type: new Schema(
        {
          action: { type: String, enum: SAFETY_ACTIONS, required: true },
          category: { type: String, enum: SAFETY_CATEGORIES, required: true },
          ruleId: { type: String, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /** Assistant messages produced by a model. */
    model: String,
    promptVersion: String,
    /** Usage summary; the per-call rows are in `ai_usage` with `refId` = this message's id. */
    usage: {
      type: new Schema(
        {
          calls: { type: Number, required: true },
          inputTokens: { type: Number, required: true },
          outputTokens: { type: Number, required: true },
          cacheReadInputTokens: { type: Number, required: true },
          costMicroUsd: { type: Number, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    tools: { type: [String], default: undefined },
    proposalIds: { type: [Schema.Types.ObjectId], default: undefined },
    /** Why the reply is not the model's own text (refused, cut off, tool loop limit). */
    note: { type: String },
    createdAt: { type: Date, required: true },
  },
  { collection: 'coach_messages', versionKey: false },
);
messageSchema.index({ conversationId: 1, createdAt: -1, _id: -1 }, { name: 'conversation_recent' });
messageSchema.index(
  { conversationId: 1, clientMessageId: 1 },
  {
    name: 'conversation_client_id_unique',
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: 'string' } },
  },
);
messageSchema.index({ userId: 1 }, { name: 'user' });

export interface CoachMessageDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  conversationId: Types.ObjectId;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  clientMessageId?: string;
  idempotencyKey?: string;
  replyId?: Types.ObjectId;
  replyTo?: Types.ObjectId;
  safety?: { action: (typeof SAFETY_ACTIONS)[number]; category: SafetyCategory; ruleId: string };
  model?: string;
  promptVersion?: string;
  usage?: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    costMicroUsd: number;
  };
  tools?: string[];
  proposalIds?: Types.ObjectId[];
  note?: string;
  createdAt: Date;
}
export type CoachMessageModel = Model<CoachMessageDoc>;
export const CoachMessage = model('CoachMessage', messageSchema) as unknown as CoachMessageModel;

// ----- Proposals ------------------------------------------------------------------------------

const proposalSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    conversationId: { type: Schema.Types.ObjectId, required: true },
    /** The coach reply that made the proposal. */
    messageId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, enum: PROPOSAL_KINDS, required: true },
    /** The validated change, as `propose_plan_change` received it (ids resolved server-side). */
    change: { type: Schema.Types.Mixed, required: true },
    /** What the user sees on the card (before → after), computed by the engines. */
    preview: { type: Schema.Types.Mixed, required: true },
    reason: { type: String, required: true, maxlength: 300 },
    status: { type: String, enum: PROPOSAL_STATUSES, required: true },
    expiresAt: { type: Date, required: true },
    decidedAt: { type: Date, default: null },
    /** Why accepting failed re-validation (status "stale"). */
    staleReason: { type: String },
  },
  { collection: 'coach_proposals', timestamps: true, versionKey: false, minimize: false },
);
proposalSchema.index({ userId: 1, status: 1, createdAt: -1 }, { name: 'user_status_recent' });
proposalSchema.index({ conversationId: 1 }, { name: 'conversation' });
proposalSchema.index(
  { expiresAt: 1 },
  { name: 'ttl_after_expiry_30d', expireAfterSeconds: PROPOSAL_RETENTION_DAYS * 86_400 },
);

export interface CoachProposalDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  conversationId: Types.ObjectId;
  messageId: Types.ObjectId;
  kind: ProposalKind;
  change: Record<string, unknown>;
  preview: Record<string, unknown>;
  reason: string;
  status: ProposalStatus;
  expiresAt: Date;
  decidedAt: Date | null;
  staleReason?: string;
  createdAt: Date;
  updatedAt: Date;
}
export type CoachProposalModel = Model<CoachProposalDoc>;
export const CoachProposal = model(
  'CoachProposal',
  proposalSchema,
) as unknown as CoachProposalModel;

// ----- Memories -------------------------------------------------------------------------------

const memorySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    fact: { type: String, required: true, maxlength: 200 },
    kind: { type: String, enum: MEMORY_KINDS, required: true },
    /** Hash of the normalised fact: the same fact is stored once. */
    key: { type: String, required: true },
    sourceMessageId: { type: Schema.Types.ObjectId, required: true },
    conversationId: { type: Schema.Types.ObjectId, required: true },
    createdAt: { type: Date, required: true },
  },
  { collection: 'coach_memories', versionKey: false },
);
memorySchema.index({ userId: 1, createdAt: -1 }, { name: 'user_recent' });
memorySchema.index({ userId: 1, key: 1 }, { name: 'user_key_unique', unique: true });

export interface CoachMemoryDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  fact: string;
  kind: MemoryKind;
  key: string;
  sourceMessageId: Types.ObjectId;
  conversationId: Types.ObjectId;
  createdAt: Date;
}
export type CoachMemoryModel = Model<CoachMemoryDoc>;
export const CoachMemory = model('CoachMemory', memorySchema) as unknown as CoachMemoryModel;
