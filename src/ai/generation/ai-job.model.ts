import type { Types } from 'mongoose';
import { Schema, model, type Model } from 'mongoose';
import { FALLBACK_REASONS, type FallbackReason } from './provenance.js';

export const AI_JOB_KINDS = ['meal_plan', 'workout_plan'] as const;
export type AiJobKind = (typeof AI_JOB_KINDS)[number];

export const AI_JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type AiJobStatus = (typeof AI_JOB_STATUSES)[number];

export const AI_JOB_STAGES = [
  'queued',
  'preparing',
  'generating',
  'repairing',
  'escalating',
  'saving',
  'done',
] as const;
export type AiJobStage = (typeof AI_JOB_STAGES)[number];

/** Jobs are kept for a month (status polling and support); results live on the plans. */
export const AI_JOB_TTL_DAYS = 30;

/**
 * One plan generation request. The BullMQ job carries only this document's id; status and
 * progress live here so the client can poll GET /v1/ai/jobs/{id}.
 */
const aiJobSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: AI_JOB_KINDS, required: true },
    status: { type: String, enum: AI_JOB_STATUSES, required: true },
    stage: { type: String, enum: AI_JOB_STAGES, required: true },
    progress: { type: Number, required: true, min: 0, max: 100 },
    /** Set at request time when the template must be used (no model call at all). */
    forcedFallback: { type: String, enum: FALLBACK_REASONS },
    /** Whether a quota unit was taken (and must be refunded if no model call happens). */
    quotaConsumed: { type: Boolean, required: true, default: false },
    result: {
      type: new Schema(
        {
          planId: { type: Schema.Types.ObjectId, required: true },
          mode: { type: String, enum: ['ai', 'template'], required: true },
          model: String,
          promptVersion: String,
          fallbackReason: { type: String, enum: FALLBACK_REASONS },
          attempts: { type: Number, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    error: {
      type: new Schema({ code: String, message: String }, { _id: false }),
      default: undefined,
    },
    startedAt: Date,
    finishedAt: Date,
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'ai_jobs', versionKey: false },
);
// Mirrored by migration 20261228000000-ai.
aiJobSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_created' });
aiJobSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: AI_JOB_TTL_DAYS * 86_400, name: 'ttl_30d' },
);

export interface AiJobDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  kind: AiJobKind;
  status: AiJobStatus;
  stage: AiJobStage;
  progress: number;
  forcedFallback?: FallbackReason;
  quotaConsumed: boolean;
  result?: {
    planId: Types.ObjectId;
    mode: 'ai' | 'template';
    model?: string;
    promptVersion?: string;
    fallbackReason?: FallbackReason;
    attempts: number;
  };
  error?: { code: string; message: string };
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
export type AiJobModel = Model<AiJobDoc>;
export const AiJob = model('AiJob', aiJobSchema) as unknown as AiJobModel;
