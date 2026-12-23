import { model, Schema, type Model, type Types } from 'mongoose';
import { cmsMetaSchema, type CmsMeta } from '../cms/cms-meta.js';

/**
 * Phase 7 progress collections. Index names and options are mirrored by migration
 * 20261230000000-progress (checked by the integration tests). Everything here is the user's
 * data and is erased by `ProgressService.deleteForUser` / `NotificationService.deleteForUser`.
 */

export const METRIC_SOURCES = ['manual', 'health_connect'] as const;
export type MetricSource = (typeof METRIC_SOURCES)[number];

/** Measurement fields of a body-metric entry, with their limits. */
export const BODY_FIELDS = {
  weightKg: { min: 30, max: 300 },
  waistCm: { min: 40, max: 200 },
  chestCm: { min: 50, max: 200 },
  armCm: { min: 15, max: 70 },
  hipCm: { min: 50, max: 200 },
  thighCm: { min: 25, max: 120 },
  neckCm: { min: 20, max: 70 },
  bodyFatPct: { min: 3, max: 70 },
} as const;
export type BodyField = keyof typeof BODY_FIELDS;

// ----- body_metrics ------------------------------------------------------------------------
const bodyMetricSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: String, required: true },
    measuredAt: { type: Date, required: true },
    localDate: { type: String, required: true },
    weightKg: Number,
    waistCm: Number,
    chestCm: Number,
    armCm: Number,
    hipCm: Number,
    thighCm: Number,
    neckCm: Number,
    bodyFatPct: Number,
    note: String,
    source: { type: String, enum: METRIC_SOURCES, required: true },
    deleted: { type: Boolean, required: true, default: false },
    clientUpdatedAt: { type: Date, required: true },
    payloadHash: { type: String, required: true },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'body_metrics', timestamps: true, minimize: false },
);
bodyMetricSchema.index({ userId: 1, clientId: 1 }, { unique: true, name: 'user_client_id' });
bodyMetricSchema.index({ userId: 1, measuredAt: -1 }, { name: 'user_measured' });
bodyMetricSchema.index({ userId: 1, localDate: -1 }, { name: 'user_local_date' });

export interface BodyMetricDoc extends Partial<Record<BodyField, number>> {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  clientId: string;
  measuredAt: Date;
  localDate: string;
  note?: string;
  source: MetricSource;
  deleted: boolean;
  clientUpdatedAt: Date;
  payloadHash: string;
  schemaVersion: number;
  createdAt: Date;
  updatedAt: Date;
}
export const BodyMetric = model('BodyMetric', bodyMetricSchema) as unknown as Model<BodyMetricDoc>;

// ----- sleep_logs --------------------------------------------------------------------------
const sleepSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: String, required: true },
    /** The local date the user woke up on. */
    localDate: { type: String, required: true },
    hours: { type: Number, required: true },
    quality: Number,
    bedAt: Date,
    wakeAt: Date,
    source: { type: String, enum: METRIC_SOURCES, required: true },
    deleted: { type: Boolean, required: true, default: false },
    clientUpdatedAt: { type: Date, required: true },
    payloadHash: { type: String, required: true },
  },
  { collection: 'sleep_logs', timestamps: true, minimize: false },
);
sleepSchema.index({ userId: 1, clientId: 1 }, { unique: true, name: 'user_client_id' });
sleepSchema.index({ userId: 1, localDate: -1 }, { name: 'user_local_date' });

export interface SleepLogDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  clientId: string;
  localDate: string;
  hours: number;
  quality?: number;
  bedAt?: Date;
  wakeAt?: Date;
  source: MetricSource;
  deleted: boolean;
  clientUpdatedAt: Date;
  payloadHash: string;
  createdAt: Date;
  updatedAt: Date;
}
export const SleepLog = model('SleepLog', sleepSchema) as unknown as Model<SleepLogDoc>;

// ----- step_logs: one document per user, local date and source -----------------------------
const stepSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    localDate: { type: String, required: true },
    source: { type: String, enum: METRIC_SOURCES, required: true },
    count: { type: Number, required: true },
    deleted: { type: Boolean, required: true, default: false },
    clientUpdatedAt: { type: Date, required: true },
    payloadHash: { type: String, required: true },
  },
  { collection: 'step_logs', timestamps: true, minimize: false },
);
stepSchema.index(
  { userId: 1, localDate: -1, source: 1 },
  { unique: true, name: 'user_date_source' },
);

export interface StepLogDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  localDate: string;
  source: MetricSource;
  count: number;
  deleted: boolean;
  clientUpdatedAt: Date;
  payloadHash: string;
  createdAt: Date;
  updatedAt: Date;
}
export const StepLog = model('StepLog', stepSchema) as unknown as Model<StepLogDoc>;

// ----- achievements (content) and user_achievements -----------------------------------------
const localizedSchema = new Schema(
  { en: { type: String, required: true }, hi: { type: String, required: true } },
  { _id: false },
);

const achievementSchema = new Schema(
  {
    code: { type: String, required: true },
    category: { type: String, required: true },
    metric: { type: String, required: true },
    threshold: { type: Number, required: true },
    icon: { type: String, required: true },
    order: { type: Number, required: true },
    title: { type: localizedSchema, required: true },
    description: { type: localizedSchema, required: true },
    active: { type: Boolean, required: true, default: true },
    contentHash: { type: String, required: true },
    cms: { type: cmsMetaSchema, required: false },
  },
  { collection: 'achievements', timestamps: true },
);
achievementSchema.index({ code: 1 }, { unique: true, name: 'code_unique' });

export interface Localized {
  en: string;
  hi: string;
}
export interface AchievementDoc {
  _id: Types.ObjectId;
  code: string;
  category: string;
  metric: string;
  threshold: number;
  icon: string;
  order: number;
  title: Localized;
  description: Localized;
  active: boolean;
  contentHash: string;
  cms?: CmsMeta;
}
export const Achievement = model(
  'Achievement',
  achievementSchema,
) as unknown as Model<AchievementDoc>;

const userAchievementSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    code: { type: String, required: true },
    earnedAt: { type: Date, required: true },
    /** Value of the metric when earned (for "you completed 10 workouts"). */
    value: { type: Number, required: true },
  },
  { collection: 'user_achievements', timestamps: { createdAt: true, updatedAt: false } },
);
userAchievementSchema.index({ userId: 1, code: 1 }, { unique: true, name: 'user_code_unique' });
userAchievementSchema.index({ userId: 1, earnedAt: -1 }, { name: 'user_earned' });

export interface UserAchievementDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  code: string;
  earnedAt: Date;
  value: number;
  createdAt: Date;
}
export const UserAchievement = model(
  'UserAchievement',
  userAchievementSchema,
) as unknown as Model<UserAchievementDoc>;

// ----- weekly_reports ----------------------------------------------------------------------
const weeklyReportSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** Monday of the reported week (local date). */
    weekStart: { type: String, required: true },
    weekEnd: { type: String, required: true },
    /** The summary payload (deterministic numbers and insight codes). */
    summary: { type: Schema.Types.Mixed, required: true },
    headline: { type: Schema.Types.Mixed, required: true },
    engineVersion: { type: String, required: true },
    generatedAt: { type: Date, required: true },
  },
  { collection: 'weekly_reports', timestamps: true, minimize: false },
);
weeklyReportSchema.index({ userId: 1, weekStart: -1 }, { unique: true, name: 'user_week_unique' });

export interface WeeklyReportDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  weekStart: string;
  weekEnd: string;
  summary: Record<string, unknown>;
  headline: { code: string; tone: string; params: Record<string, number> } | null;
  engineVersion: string;
  generatedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export const WeeklyReport = model(
  'WeeklyReport',
  weeklyReportSchema,
) as unknown as Model<WeeklyReportDoc>;
