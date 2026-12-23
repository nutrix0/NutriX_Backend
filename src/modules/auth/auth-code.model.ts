import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';

export const CODE_PURPOSES = ['verify_email', 'reset_password', 'delete_account'] as const;
export type CodePurpose = (typeof CODE_PURPOSES)[number];

/** Short-lived one-time codes sent by email. Only a keyed hash of the code is stored. */
const authCodeSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    purpose: { type: String, enum: CODE_PURPOSES, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  { collection: 'auth_codes', timestamps: { createdAt: true, updatedAt: false } },
);

// Mirrored by migration 20261223000000-auth-onboarding.
authCodeSchema.index({ userId: 1, purpose: 1, createdAt: -1 }, { name: 'user_purpose_created' });
authCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3_600, name: 'expiry_ttl' });

export type AuthCodeDoc = InferSchemaType<typeof authCodeSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
};
export type AuthCodeModel = Model<InferSchemaType<typeof authCodeSchema>>;
export const AuthCode: AuthCodeModel = model('AuthCode', authCodeSchema);
