import { model, Schema, type Model, type Types } from 'mongoose';

/** Mirrored by migration 20261230000000-progress. */

export const NOTIFICATION_CATEGORIES = [
  'workout_reminder',
  'meal_logging_reminder',
  'water_reminder',
  'weekly_report',
  'achievements',
  'coach',
  /** Staff replies to support tickets. */
  'support',
  /** Product news from staff campaigns (not promotional). */
  'announcements',
  /** Promotional campaigns: opt-in, and only with marketing consent. */
  'offers',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const PUSH_PLATFORMS = ['android', 'ios'] as const;

// ----- push_tokens -------------------------------------------------------------------------
const pushTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    token: { type: String, required: true },
    platform: { type: String, enum: PUSH_PLATFORMS, required: true },
    lastSeenAt: { type: Date, required: true },
  },
  { collection: 'push_tokens', timestamps: true },
);
pushTokenSchema.index({ token: 1 }, { unique: true, name: 'token_unique' });
pushTokenSchema.index({ userId: 1 }, { name: 'user' });

export interface PushTokenDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  token: string;
  platform: (typeof PUSH_PLATFORMS)[number];
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export const PushToken = model('PushToken', pushTokenSchema) as unknown as Model<PushTokenDoc>;

// ----- notification_preferences: one document per user ---------------------------------------
const categoryPrefSchema = new Schema(
  {
    enabled: { type: Boolean, required: true },
    push: { type: Boolean, required: true },
    /** Local "HH:MM" for reminders; null for event categories. */
    time: { type: String, default: null },
  },
  { _id: false },
);

const prefsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    categories: {
      type: new Schema(
        Object.fromEntries(
          NOTIFICATION_CATEGORIES.map((c) => [c, { type: categoryPrefSchema, required: true }]),
        ),
        { _id: false },
      ),
      required: true,
    },
    quietHours: {
      type: new Schema(
        { start: { type: String, required: true }, end: { type: String, required: true } },
        { _id: false },
      ),
      required: true,
    },
  },
  { collection: 'notification_preferences', timestamps: true, minimize: false },
);
prefsSchema.index({ userId: 1 }, { unique: true, name: 'user_unique' });

export interface CategoryPref {
  enabled: boolean;
  push: boolean;
  time: string | null;
}
export interface NotificationPreferencesDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  categories: Record<NotificationCategory, CategoryPref>;
  quietHours: { start: string; end: string };
  createdAt: Date;
  updatedAt: Date;
}
export const NotificationPreferences = model(
  'NotificationPreferences',
  prefsSchema,
) as unknown as Model<NotificationPreferencesDoc>;

// ----- notifications (inbox) -----------------------------------------------------------------
export const PUSH_STATES = ['none', 'deferred', 'sent', 'failed', 'skipped'] as const;
export type PushState = (typeof PUSH_STATES)[number];

const notificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    category: { type: String, enum: NOTIFICATION_CATEGORIES, required: true },
    /** Message code; text is rendered in the reader's language (en/hi) at read time. */
    code: { type: String, required: true },
    params: { type: Schema.Types.Mixed, default: {} },
    /** Deep link for the app, e.g. `nutrix://progress/weekly/2026-12-21`. */
    link: String,
    /** user/category/day key: a second reminder of the same kind that day is dropped. */
    dedupKey: String,
    readAt: Date,
    push: { type: String, enum: PUSH_STATES, required: true, default: 'none' },
    pushedAt: Date,
  },
  { collection: 'notifications', timestamps: true, minimize: false },
);
notificationSchema.index({ userId: 1, createdAt: -1, _id: -1 }, { name: 'user_recent' });
// Unread = no readAt (a partial index can't express $exists: false).
notificationSchema.index({ userId: 1, readAt: 1 }, { name: 'user_unread' });
notificationSchema.index(
  { dedupKey: 1 },
  {
    name: 'dedup_unique',
    unique: true,
    partialFilterExpression: { dedupKey: { $type: 'string' } },
  },
);
notificationSchema.index(
  { push: 1, createdAt: 1 },
  { name: 'push_deferred', partialFilterExpression: { push: 'deferred' } },
);
notificationSchema.index({ createdAt: 1 }, { name: 'ttl_180d', expireAfterSeconds: 180 * 86_400 });

export interface NotificationDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  category: NotificationCategory;
  code: string;
  params: Record<string, string | number>;
  link?: string;
  dedupKey?: string;
  readAt?: Date;
  push: PushState;
  pushedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
export const Notification = model(
  'Notification',
  notificationSchema,
) as unknown as Model<NotificationDoc>;
