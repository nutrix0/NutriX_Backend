import { Schema, type Types } from 'mongoose';
import { z } from 'zod';

/** Why a generation job saved the deterministic template plan instead of the model's plan. */
export const FALLBACK_REASONS = [
  /** No API key configured (AI disabled). */
  'ai_unavailable',
  /** The global daily AI budget is used up. */
  'budget_exhausted',
  /** Health screening rules out AI training plans (e.g. pregnancy). */
  'screening_no_ai',
  /** The model declined (after escalation). */
  'refused',
  /** Timeouts, rate limits or provider errors. */
  'provider_error',
  /** No attempt produced a plan that passed the checks (after repair and escalation). */
  'validation_failed',
] as const;
export type FallbackReason = (typeof FALLBACK_REASONS)[number];

/** Provenance of a plan made by an AI generation job (stored on meal and workout plans). */
export interface PlanGeneration {
  mode: 'ai' | 'template';
  model?: string;
  promptVersion?: string;
  validatorVersion?: string;
  fallbackReason?: FallbackReason;
  /** Model calls made (0 when the template was used straight away). */
  attempts?: number;
  /** Share of the model's picks the final plan kept (0–1). */
  pickAdherence?: number;
  jobId?: Types.ObjectId;
}

/** Mongoose sub-schema for `PlanGeneration` fields (merged into existing `generation` objects). */
export const generationFields = {
  mode: { type: String, enum: ['ai', 'template'] },
  model: String,
  promptVersion: String,
  fallbackReason: { type: String, enum: FALLBACK_REASONS },
  attempts: Number,
  pickAdherence: Number,
  jobId: Schema.Types.ObjectId,
} as const;

export const GenerationViewSchema = z
  .object({
    mode: z.enum(['ai', 'template']),
    model: z.string().nullable(),
    promptVersion: z.string().nullable(),
    fallbackReason: z.enum(FALLBACK_REASONS).nullable(),
    attempts: z.number().int(),
    jobId: z.string().nullable(),
  })
  .meta({
    id: 'PlanGeneration',
    description:
      'Set on plans made by an AI generation job. mode "template" with a fallbackReason means the standard plan was used instead of the AI plan.',
  });

export function generationView(g: Partial<PlanGeneration> | undefined | null) {
  if (!g?.mode) return null;
  return {
    mode: g.mode,
    model: g.model ?? null,
    promptVersion: g.promptVersion ?? null,
    fallbackReason: g.fallbackReason ?? null,
    attempts: g.attempts ?? 0,
    jobId: g.jobId ? g.jobId.toHexString() : null,
  };
}
