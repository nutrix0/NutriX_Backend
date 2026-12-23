import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';
import type { TargetInputs, Targets } from '../../engine/targets.js';

export const TARGET_REASONS = [
  'onboarding',
  'profile_update',
  'goal_change',
  'health_update',
  'recalculation',
] as const;
export type TargetReason = (typeof TARGET_REASONS)[number];

/**
 * Deterministic targets history. Rows are append-only: a change in inputs adds a row, so
 * the user (and support) can see what changed and why. `result` is the engine's output as is.
 */
const targetsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    effectiveFrom: { type: Date, required: true },
    reason: { type: String, enum: TARGET_REASONS, required: true },
    engineVersion: { type: String, required: true },
    /** sha256 of engine version + inputs + safety context; equal hash = same result. */
    inputsHash: { type: String, required: true },
    inputs: { type: Schema.Types.Mixed, required: true },
    result: { type: Schema.Types.Mixed, required: true },
    /** Computed with health-screening data; deleted if health consent is withdrawn. */
    healthInfluenced: { type: Boolean, required: true, default: false },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'targets', timestamps: { createdAt: true, updatedAt: false }, minimize: false },
);

// Mirrored by migration 20261223100000-fitness-targets.
targetsSchema.index({ userId: 1, effectiveFrom: -1, _id: -1 }, { name: 'user_effective_from' });

export type TargetsDoc = Omit<InferSchemaType<typeof targetsSchema>, 'inputs' | 'result'> & {
  _id: Types.ObjectId;
  inputs: TargetInputs;
  result: Targets;
};
export type TargetsModel = Model<InferSchemaType<typeof targetsSchema>>;
export const TargetsRecord: TargetsModel = model('Targets', targetsSchema);
