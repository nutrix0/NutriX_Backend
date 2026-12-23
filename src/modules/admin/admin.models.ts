import { model, Schema, type Model, type Types } from 'mongoose';
import { ROLES, type Role } from '../users/roles.js';

/**
 * Admin (Phase 10) collections. Index names and options are mirrored by migration
 * 20270101100000-admin (checked by test/integration/admin.test.ts).
 */

// ----- Staff two-step verification ---------------------------------------------------------------

const recoveryCodeSchema = new Schema(
  { hash: { type: String, required: true }, usedAt: { type: Date, default: null } },
  { _id: false },
);

/** One per staff account: the TOTP secret (encrypted with the user's data key) and recovery codes. */
const staffSecuritySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** Encrypted (FieldCipher) base32 secret; null until enrolment starts. */
    totpSecret: { type: String, default: null },
    totpConfirmedAt: { type: Date, default: null },
    /** Highest TOTP time step accepted: an older or equal step is a replay. */
    lastTotpStep: { type: Number, default: 0 },
    recoveryCodes: { type: [recoveryCodeSchema], default: [] },
    /** Set by the bootstrap script and invites: the password must be changed at next sign-in. */
    passwordChangeRequired: { type: Boolean, default: false },
  },
  { collection: 'staff_security', timestamps: true, versionKey: false },
);
staffSecuritySchema.index({ userId: 1 }, { unique: true, name: 'user_unique' });

export interface StaffSecurityDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  totpSecret: string | null;
  totpConfirmedAt: Date | null;
  lastTotpStep: number;
  recoveryCodes: { hash: string; usedAt: Date | null }[];
  passwordChangeRequired: boolean;
  createdAt: Date;
  updatedAt: Date;
}
export const StaffSecurity = model(
  'StaffSecurity',
  staffSecuritySchema,
) as unknown as Model<StaffSecurityDoc>;

/**
 * An admin-scoped session: created only after password + TOTP. Admin routes require one for the
 * access token's session id. 30 min idle, 8 h absolute.
 */
const adminSessionSchema = new Schema(
  {
    sessionId: { type: Schema.Types.ObjectId, ref: 'Session', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    amr: { type: [String], default: [] },
    mfaAt: { type: Date, required: true },
    stepUpAt: { type: Date, default: null },
    lastActivityAt: { type: Date, required: true },
    absoluteExpiresAt: { type: Date, required: true },
  },
  { collection: 'admin_sessions', versionKey: false },
);
adminSessionSchema.index({ sessionId: 1 }, { unique: true, name: 'session_unique' });
adminSessionSchema.index({ userId: 1 }, { name: 'user_1' });
adminSessionSchema.index({ absoluteExpiresAt: 1 }, { name: 'absolute_ttl', expireAfterSeconds: 0 });

export interface AdminSessionDoc {
  _id: Types.ObjectId;
  sessionId: Types.ObjectId;
  userId: Types.ObjectId;
  amr: string[];
  mfaAt: Date;
  stepUpAt: Date | null;
  lastActivityAt: Date;
  absoluteExpiresAt: Date;
}
export const AdminSession = model(
  'AdminSession',
  adminSessionSchema,
) as unknown as Model<AdminSessionDoc>;

/** Pending staff invitation (single use, 72 h). Holds an email until accepted, never a user id. */
const staffInviteSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    role: { type: String, enum: ROLES, required: true },
    tokenHash: { type: String, required: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, required: true },
    acceptedAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'staff_invites', versionKey: false },
);
staffInviteSchema.index({ tokenHash: 1 }, { unique: true, name: 'token_unique' });
staffInviteSchema.index({ expiresAt: 1 }, { name: 'expiry_ttl', expireAfterSeconds: 7 * 86_400 });

export interface StaffInviteDoc {
  _id: Types.ObjectId;
  email: string;
  role: Role;
  tokenHash: string;
  invitedBy: Types.ObjectId;
  expiresAt: Date;
  acceptedAt: Date | null;
  createdAt: Date;
}
export const StaffInvite = model(
  'StaffInvite',
  staffInviteSchema,
) as unknown as Model<StaffInviteDoc>;

// ----- Audit log ---------------------------------------------------------------------------------

/**
 * Append-only record of every staff write. Each entry carries the hash of the previous one
 * (`prevHash`) and its own (`hash`), so editing or deleting an entry breaks the chain.
 * Uses `actorId` / `targetId` (not `userId`) on purpose: it outlives account erasure.
 */
const auditLogSchema = new Schema(
  {
    seq: { type: Number, required: true },
    at: { type: Date, required: true },
    actorId: { type: Schema.Types.ObjectId, default: null },
    actorRole: { type: String, required: true },
    action: { type: String, required: true, maxlength: 80 },
    targetType: { type: String, required: true, maxlength: 40 },
    targetId: { type: String, default: null, maxlength: 120 },
    reason: { type: String, default: null, maxlength: 500 },
    requestId: { type: String, default: null, maxlength: 80 },
    ipHash: { type: String, default: null },
    changes: { type: Schema.Types.Mixed, default: null },
    prevHash: { type: String, required: true },
    hash: { type: String, required: true },
  },
  { collection: 'audit_log', versionKey: false, minimize: false },
);
auditLogSchema.index({ seq: 1 }, { unique: true, name: 'seq_unique' });
auditLogSchema.index({ actorId: 1, at: -1 }, { name: 'actor_at' });
auditLogSchema.index({ targetType: 1, targetId: 1, at: -1 }, { name: 'target_at' });
auditLogSchema.index({ action: 1, at: -1 }, { name: 'action_at' });

export interface AuditLogDoc {
  _id: Types.ObjectId;
  seq: number;
  at: Date;
  actorId: Types.ObjectId | null;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string | null;
  reason: string | null;
  requestId: string | null;
  ipHash: string | null;
  changes: { before?: unknown; after?: unknown } | null;
  prevHash: string;
  hash: string;
}
export const AuditLog = model('AuditLog', auditLogSchema) as unknown as Model<AuditLogDoc>;

// ----- System config history ---------------------------------------------------------------------

const configHistorySchema = new Schema(
  {
    key: { type: String, required: true, maxlength: 120 },
    version: { type: Number, required: true },
    value: { type: Schema.Types.Mixed, required: true },
    updatedBy: { type: String, required: true, maxlength: 64 },
    reason: { type: String, default: null, maxlength: 500 },
    at: { type: Date, required: true },
  },
  { collection: 'system_config_history', versionKey: false, minimize: false },
);
configHistorySchema.index({ key: 1, version: -1 }, { unique: true, name: 'key_version_unique' });

export interface ConfigHistoryDoc {
  _id: Types.ObjectId;
  key: string;
  version: number;
  value: unknown;
  updatedBy: string;
  reason: string | null;
  at: Date;
}
export const ConfigHistory = model(
  'ConfigHistory',
  configHistorySchema,
) as unknown as Model<ConfigHistoryDoc>;

// ----- Notification campaigns ------------------------------------------------------------------

export const CAMPAIGN_STATUSES = [
  'draft',
  'scheduled',
  'sending',
  'sent',
  'cancelled',
  'failed',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

const localizedSchema = new Schema(
  {
    en: { type: String, required: true, maxlength: 400 },
    hi: { type: String, default: null, maxlength: 400 },
  },
  { _id: false },
);

const campaignSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 120 },
    title: { type: localizedSchema, required: true },
    body: { type: localizedSchema, required: true },
    link: { type: String, default: null, maxlength: 300 },
    /** Promotional campaigns reach only people who opted into offers (and marketing consent). */
    promotional: { type: Boolean, required: true, default: false },
    /** Also push (only to those who turned push on for the category, outside quiet hours). */
    push: { type: Boolean, required: true, default: false },
    segment: {
      tiers: { type: [String], default: [] },
      locales: { type: [String], default: [] },
      inactiveDays: { type: Number, default: null },
      onboardingIncomplete: { type: Boolean, default: false },
    },
    status: { type: String, enum: CAMPAIGN_STATUSES, required: true, default: 'draft' },
    scheduledFor: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    /** Last user id processed, so a crashed send resumes where it stopped. */
    cursor: { type: Schema.Types.ObjectId, default: null },
    counts: {
      targeted: { type: Number, default: 0 },
      inbox: { type: Number, default: 0 },
      push: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
    },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    error: { type: String, default: null, maxlength: 300 },
  },
  { collection: 'notification_campaigns', timestamps: true, versionKey: false, minimize: false },
);
campaignSchema.index({ status: 1, scheduledFor: 1 }, { name: 'status_scheduled' });
campaignSchema.index({ createdAt: -1 }, { name: 'created_desc' });

export interface CampaignSegment {
  tiers: ('free' | 'premium')[];
  locales: ('en' | 'hi')[];
  inactiveDays: number | null;
  onboardingIncomplete: boolean;
}
export interface CampaignDoc {
  _id: Types.ObjectId;
  name: string;
  title: { en: string; hi: string | null };
  body: { en: string; hi: string | null };
  link: string | null;
  promotional: boolean;
  push: boolean;
  segment: CampaignSegment;
  status: CampaignStatus;
  scheduledFor: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  cursor: Types.ObjectId | null;
  counts: { targeted: number; inbox: number; push: number; skipped: number };
  createdBy: Types.ObjectId;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}
export const Campaign = model('Campaign', campaignSchema) as unknown as Model<CampaignDoc>;

// ----- Support tickets and feedback ------------------------------------------------------------

export const TICKET_CATEGORIES = [
  'account',
  'billing',
  'workouts',
  'nutrition',
  'bug',
  'feature_request',
  'privacy',
  'other',
] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];
export const TICKET_STATUSES = ['open', 'pending_user', 'resolved', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

const ticketMessageSchema = new Schema(
  {
    author: { type: String, enum: ['user', 'staff'], required: true },
    staffId: { type: Schema.Types.ObjectId, default: null },
    body: { type: String, required: true, maxlength: 5_000 },
    /** Internal notes are visible to staff only. */
    internal: { type: Boolean, default: false },
    at: { type: Date, required: true },
  },
  { _id: true },
);

const supportTicketSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    number: { type: Number, required: true },
    subject: { type: String, required: true, maxlength: 200 },
    category: { type: String, enum: TICKET_CATEGORIES, required: true },
    status: { type: String, enum: TICKET_STATUSES, required: true, default: 'open' },
    assigneeId: { type: Schema.Types.ObjectId, default: null },
    messages: { type: [ticketMessageSchema], default: [] },
    lastMessageAt: { type: Date, required: true },
    lastAuthor: { type: String, enum: ['user', 'staff'], required: true },
  },
  { collection: 'support_tickets', timestamps: true, versionKey: false },
);
supportTicketSchema.index({ userId: 1, lastMessageAt: -1 }, { name: 'user_recent' });
supportTicketSchema.index({ status: 1, lastMessageAt: -1 }, { name: 'status_recent' });
supportTicketSchema.index({ assigneeId: 1, status: 1 }, { name: 'assignee_status' });
supportTicketSchema.index({ number: 1 }, { unique: true, name: 'number_unique' });

export interface TicketMessage {
  _id: Types.ObjectId;
  author: 'user' | 'staff';
  staffId: Types.ObjectId | null;
  body: string;
  internal: boolean;
  at: Date;
}
export interface SupportTicketDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  number: number;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  assigneeId: Types.ObjectId | null;
  messages: TicketMessage[];
  lastMessageAt: Date;
  lastAuthor: 'user' | 'staff';
  createdAt: Date;
  updatedAt: Date;
}
export const SupportTicket = model(
  'SupportTicket',
  supportTicketSchema,
) as unknown as Model<SupportTicketDoc>;

const feedbackSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    message: { type: String, default: null, maxlength: 2_000 },
    screen: { type: String, default: null, maxlength: 60 },
    appVersion: { type: String, default: null, maxlength: 32 },
    platform: { type: String, default: null, maxlength: 16 },
    createdAt: { type: Date, required: true },
  },
  { collection: 'feedback', versionKey: false },
);
feedbackSchema.index({ createdAt: -1 }, { name: 'created_desc' });
feedbackSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_created' });

export interface FeedbackDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  rating: number;
  message: string | null;
  screen: string | null;
  appVersion: string | null;
  platform: string | null;
  createdAt: Date;
}
export const Feedback = model('Feedback', feedbackSchema) as unknown as Model<FeedbackDoc>;

// ----- Analytics ---------------------------------------------------------------------------------

/** One row per user per active day (India time), for DAU/WAU/MAU. Kept 400 days. */
const activityDaySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    day: { type: String, required: true, maxlength: 10 },
    at: { type: Date, required: true },
  },
  { collection: 'activity_days', versionKey: false },
);
activityDaySchema.index({ userId: 1, day: 1 }, { unique: true, name: 'user_day_unique' });
activityDaySchema.index({ day: 1 }, { name: 'day_1' });
activityDaySchema.index({ at: 1 }, { name: 'ttl_400d', expireAfterSeconds: 400 * 86_400 });

export interface ActivityDayDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  day: string;
  at: Date;
}
export const ActivityDay = model(
  'ActivityDay',
  activityDaySchema,
) as unknown as Model<ActivityDayDoc>;

/** Nightly roll-up: aggregates only, never per-user data. */
const analyticsDailySchema = new Schema(
  {
    day: { type: String, required: true, maxlength: 10 },
    metrics: { type: Schema.Types.Mixed, required: true },
    computedAt: { type: Date, required: true },
  },
  { collection: 'analytics_daily', versionKey: false, minimize: false },
);
analyticsDailySchema.index({ day: 1 }, { unique: true, name: 'day_unique' });

export interface AnalyticsDailyDoc {
  _id: Types.ObjectId;
  day: string;
  metrics: Record<string, number>;
  computedAt: Date;
}
export const AnalyticsDaily = model(
  'AnalyticsDaily',
  analyticsDailySchema,
) as unknown as Model<AnalyticsDailyDoc>;

/** Sequence numbers (support ticket numbers). */
const adminCounterSchema = new Schema(
  { _id: { type: String, required: true }, value: { type: Number, required: true, default: 0 } },
  { collection: 'admin_counters', versionKey: false },
);
export const AdminCounter = model('AdminCounter', adminCounterSchema) as unknown as Model<{
  _id: string;
  value: number;
}>;
