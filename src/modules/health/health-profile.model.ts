import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';
import { RISK_LEVELS } from '../../engine/vocab.js';

/**
 * Sensitive health answers, encrypted with the user's data key. Only non-identifying
 * metadata is stored in the clear.
 */
const healthProfileSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    questionnaireVersion: { type: Number, required: true },
    /** `v1.<nonce>.<ciphertext>.<tag>` (AES-256-GCM, AAD = `<userId>:health_profiles.answers`). */
    answersEnc: { type: String, required: true },
    answeredAt: { type: Date, required: true },
    /**
     * Safety assessment. Constraint tags and matched rules can reveal a condition (for example
     * `hide_calorie_numbers`), so they're encrypted too. Only the coarse level and the
     * clearance flag stay in the clear, for aggregate reporting.
     */
    assessmentEnc: { type: String },
    riskLevel: { type: String, enum: RISK_LEVELS, required: true, default: 'unassessed' },
    requiresClearance: { type: Boolean, required: true, default: false },
    assessorVersion: { type: String },
    assessedAt: { type: Date },
  },
  { collection: 'health_profiles', timestamps: true },
);

// Mirrored by migrations 20261223000000-auth-onboarding and 20261223100000-fitness-targets.
healthProfileSchema.index({ userId: 1 }, { unique: true, name: 'user_1' });
healthProfileSchema.index({ riskLevel: 1 }, { name: 'risk_level_1' });

export type HealthProfileDoc = InferSchemaType<typeof healthProfileSchema> & {
  _id: Types.ObjectId;
};
export type HealthProfileModel = Model<InferSchemaType<typeof healthProfileSchema>>;
export const HealthProfile: HealthProfileModel = model('HealthProfile', healthProfileSchema);
