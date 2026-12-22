import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';

export const CONSENT_PURPOSES = [
  'terms',
  'privacy_notice',
  'health_data_processing',
  'ai_processing',
  'ai_memory',
  'marketing_push',
  'marketing_email',
  'personalized_ads',
  'analytics',
] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

/**
 * Append-only consent ledger: every grant and withdrawal is a new row (DPDP: consent must be
 * demonstrable). The current state of a purpose is its latest row.
 */
const consentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    purpose: { type: String, enum: CONSENT_PURPOSES, required: true },
    granted: { type: Boolean, required: true },
    /** Version of the document (terms or privacy notice) the user was shown. */
    noticeVersion: { type: String, required: true, maxlength: 64 },
    locale: { type: String, enum: ['en', 'hi'], required: true },
    channel: { type: String, enum: ['android', 'ios', 'web', 'unknown'], required: true },
    ipHash: { type: String },
  },
  { collection: 'consents', timestamps: { createdAt: true, updatedAt: false } },
);

// Mirrored by migration 20261223000000-auth-onboarding.
consentSchema.index({ userId: 1, purpose: 1, createdAt: -1 }, { name: 'user_purpose_created' });

export type ConsentDoc = InferSchemaType<typeof consentSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export type ConsentModel = Model<InferSchemaType<typeof consentSchema>>;
export const Consent: ConsentModel = model('Consent', consentSchema);
