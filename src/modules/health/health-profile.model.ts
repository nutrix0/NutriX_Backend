import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';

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
    /** Set by the safety engine (Phase 3). */
    riskLevel: {
      type: String,
      enum: ['unassessed', 'low', 'moderate', 'high', 'blocked'],
      required: true,
      default: 'unassessed',
    },
    answeredAt: { type: Date, required: true },
  },
  { collection: 'health_profiles', timestamps: true },
);

// Mirrored by migration 20261223000000-auth-onboarding.
healthProfileSchema.index({ userId: 1 }, { unique: true, name: 'user_1' });

export type HealthProfileDoc = InferSchemaType<typeof healthProfileSchema> & {
  _id: Types.ObjectId;
};
export type HealthProfileModel = Model<InferSchemaType<typeof healthProfileSchema>>;
export const HealthProfile: HealthProfileModel = model('HealthProfile', healthProfileSchema);
