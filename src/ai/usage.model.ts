import type { Types } from 'mongoose';
import { Schema, model, type Model } from 'mongoose';
import { AI_FAILURE_REASONS, AI_FEATURES, type AiFeature } from './types.js';

export const AI_OUTCOMES = ['ok', ...AI_FAILURE_REASONS] as const;
export type AiOutcome = (typeof AI_OUTCOMES)[number];

/** Retention for the per-call ledger (cost analysis and abuse checks); no prompt or answer text. */
export const AI_USAGE_TTL_DAYS = 400;

/**
 * One row per provider call: who, which feature, which model, tokens, cost and outcome. Never
 * stores prompts, answers or anything the user typed.
 */
const aiUsageSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    feature: { type: String, enum: AI_FEATURES, required: true },
    /** The model asked for, and the model that answered (they differ after a fallback). */
    requestedModel: { type: String, required: true },
    model: { type: String, required: true },
    promptVersion: { type: String, required: true },
    jobId: Schema.Types.ObjectId,
    /** The coach reply (message id) a chat call produced. */
    refId: Schema.Types.ObjectId,
    attempt: { type: String },
    outcome: { type: String, enum: AI_OUTCOMES, required: true },
    stopReason: String,
    refusalCategory: String,
    inputTokens: { type: Number, required: true, default: 0 },
    outputTokens: { type: Number, required: true, default: 0 },
    cacheCreationInputTokens: { type: Number, required: true, default: 0 },
    cacheReadInputTokens: { type: Number, required: true, default: 0 },
    costMicroUsd: { type: Number, required: true, default: 0 },
    latencyMs: { type: Number, required: true },
    createdAt: { type: Date, required: true },
  },
  { collection: 'ai_usage', versionKey: false },
);
// Mirrored by migration 20261228000000-ai.
aiUsageSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_created' });
aiUsageSchema.index({ feature: 1, createdAt: -1 }, { name: 'feature_created' });
aiUsageSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: AI_USAGE_TTL_DAYS * 86_400, name: 'ttl_400d' },
);

export interface AiUsageDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  feature: AiFeature;
  requestedModel: string;
  model: string;
  promptVersion: string;
  jobId?: Types.ObjectId;
  refId?: Types.ObjectId;
  attempt?: string;
  outcome: AiOutcome;
  stopReason?: string;
  refusalCategory?: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costMicroUsd: number;
  latencyMs: number;
  createdAt: Date;
}
export type AiUsageModel = Model<AiUsageDoc>;
export const AiUsage = model('AiUsage', aiUsageSchema) as unknown as AiUsageModel;
