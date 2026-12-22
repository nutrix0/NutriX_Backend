import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';

/**
 * Each user's data encryption key, stored only in wrapped (encrypted) form. Deleting this
 * document makes that user's encrypted fields unreadable everywhere, backups included.
 */
const userKeySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    wrappedKey: { type: String, required: true },
    masterKeyId: { type: String, required: true },
    algorithm: { type: String, required: true, default: 'AES-256-GCM' },
  },
  { collection: 'user_keys', timestamps: true },
);

// Mirrored by migration 20261223000000-auth-onboarding.
userKeySchema.index({ userId: 1 }, { unique: true, name: 'user_1' });

export type UserKeyDoc = InferSchemaType<typeof userKeySchema> & { _id: Types.ObjectId };
export type UserKeyModel = Model<InferSchemaType<typeof userKeySchema>>;
export const UserKey: UserKeyModel = model('UserKey', userKeySchema);
