import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';

/**
 * One document per signed-in device. The refresh token rotates on every use: the current
 * token's hash is `currentTokenHash`; recently rotated hashes are kept to detect reuse
 * (a sign of theft), which revokes the whole session.
 */
const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    currentTokenHash: { type: String, required: true },
    previousTokenHashes: { type: [String], default: [] },
    device: {
      platform: { type: String, enum: ['android', 'ios', 'web', 'unknown'], default: 'unknown' },
      model: { type: String, maxlength: 100 },
      appVersion: { type: String, maxlength: 32 },
    },
    userAgent: { type: String, maxlength: 300 },
    ipHash: { type: String },
    lastUsedAt: { type: Date, required: true },
    /** Sliding expiry, extended on each refresh. */
    expiresAt: { type: Date, required: true },
    /** Hard limit: the user must sign in again after this. */
    absoluteExpiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokeReason: {
      type: String,
      enum: [
        'logout',
        'logout_all',
        'password_change',
        'password_reset',
        'token_reuse',
        'user_revoked',
        'account_claimed',
        'account_suspended',
        'account_deletion',
        'admin',
      ],
    },
  },
  { collection: 'sessions', timestamps: true },
);

// Mirrored by migration 20261223000000-auth-onboarding.
sessionSchema.index({ currentTokenHash: 1 }, { unique: true, name: 'current_token_hash_1' });
sessionSchema.index({ previousTokenHashes: 1 }, { name: 'previous_token_hashes_1' });
sessionSchema.index({ userId: 1, revokedAt: 1 }, { name: 'user_revoked_1' });
// Expired sessions are deleted by MongoDB a day after their absolute expiry.
sessionSchema.index(
  { absoluteExpiresAt: 1 },
  { expireAfterSeconds: 86_400, name: 'absolute_expiry_ttl' },
);

export type SessionDoc = InferSchemaType<typeof sessionSchema> & { _id: Types.ObjectId };
export type SessionModel = Model<InferSchemaType<typeof sessionSchema>>;
export const Session: SessionModel = model('Session', sessionSchema);
