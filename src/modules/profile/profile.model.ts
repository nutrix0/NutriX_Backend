import { Schema, model, type InferSchemaType, type Model, type Types } from 'mongoose';

/**
 * Fitness profile (non-sensitive). Sections mirror the onboarding steps and are validated by
 * the Zod step schemas before saving, so they're stored as plain objects here.
 */
const profileSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    basics: { type: Schema.Types.Mixed },
    body: { type: Schema.Types.Mixed },
    goal: { type: Schema.Types.Mixed },
    activity: { type: Schema.Types.Mixed },
    workout: { type: Schema.Types.Mixed },
    diet: { type: Schema.Types.Mixed },
    lifestyle: { type: Schema.Types.Mixed },
    onboarding: {
      version: { type: Number, required: true, default: 1 },
      completedSteps: { type: [String], default: [] },
      completedAt: { type: Date, default: null },
    },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'profiles', timestamps: true, minimize: false },
);

// Mirrored by migration 20261223000000-auth-onboarding.
profileSchema.index({ userId: 1 }, { unique: true, name: 'user_1' });

/** Mongoose always fills `onboarding` from its defaults, so it's never missing on read. */
export type ProfileDoc = Omit<InferSchemaType<typeof profileSchema>, 'onboarding'> & {
  _id: Types.ObjectId;
  updatedAt: Date;
  onboarding: { version: number; completedSteps: string[]; completedAt?: Date | null };
};
export type ProfileModel = Model<InferSchemaType<typeof profileSchema>>;
export const Profile: ProfileModel = model('Profile', profileSchema);
