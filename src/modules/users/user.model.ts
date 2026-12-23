import { Schema, model, type HydratedDocument, type InferSchemaType, type Model } from 'mongoose';
import { ROLES } from './roles.js';

export const AUTH_PROVIDERS = ['password', 'google'] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];

const authProviderSchema = new Schema(
  {
    provider: { type: String, enum: AUTH_PROVIDERS, required: true },
    /** Provider's stable account id (Google `sub`); absent for password. */
    providerUserId: { type: String },
    linkedAt: { type: Date, required: true },
  },
  { _id: false },
);

const userSchema = new Schema(
  {
    /** Lowercased and trimmed before saving. */
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    emailVerifiedAt: { type: Date, default: null },
    /** argon2id; absent for accounts that only use Google. */
    passwordHash: { type: String, select: false },
    passwordChangedAt: { type: Date },
    authProviders: { type: [authProviderSchema], default: [] },
    role: { type: String, enum: ROLES, required: true, default: 'user' },
    status: {
      type: String,
      enum: ['active', 'suspended', 'pending_deletion'],
      required: true,
      default: 'active',
    },
    /** Date of birth (UTC midnight). Used for the 18+ gate and age-based calculations. */
    dob: { type: Date, required: true },
    locale: { type: String, enum: ['en', 'hi'], required: true, default: 'en' },
    timezone: { type: String, required: true, default: 'Asia/Kolkata', maxlength: 64 },
    units: { type: String, enum: ['metric', 'imperial'], required: true, default: 'metric' },
    lastLoginAt: { type: Date },
    /** Last day (IST) the account signed in or refreshed a token; analytics only. */
    lastActiveAt: { type: Date },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'users', timestamps: true },
);

// Mirrored by migration 20261223000000-auth-onboarding.
userSchema.index({ email: 1 }, { unique: true, name: 'email_1' });
userSchema.index(
  { 'authProviders.provider': 1, 'authProviders.providerUserId': 1 },
  {
    unique: true,
    name: 'auth_provider_unique',
    partialFilterExpression: { 'authProviders.providerUserId': { $type: 'string' } },
  },
);

export type UserDoc = InferSchemaType<typeof userSchema>;
export type UserDocument = HydratedDocument<UserDoc>;
export type UserModel = Model<UserDoc>;
export const User: UserModel = model('User', userSchema);
