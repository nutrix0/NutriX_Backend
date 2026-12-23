import { Schema, model, type Model, type Types } from 'mongoose';

/**
 * Privacy (Phase 8): account deletion and data-rights bookkeeping.
 * Index names and options are mirrored by migration 20261231000000-privacy.
 */

/** staff: scheduled by support on the user's behalf (admin dashboard, audited). */
export const DELETION_CHANNELS = ['app', 'web_link', 'staff'] as const;
export type DeletionChannel = (typeof DELETION_CHANNELS)[number];

/**
 * A scheduled account deletion: one per user. It drives the erasure job and is removed as the
 * job's very last step, so a run that stops half-way is picked up again by the next one.
 */
const accountDeletionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requestedAt: { type: Date, required: true },
    scheduledFor: { type: Date, required: true },
    via: { type: String, enum: DELETION_CHANNELS, required: true },
    /** Set when the erasure job claims it; cancelling is refused from then on. */
    startedAt: { type: Date, default: null },
  },
  { collection: 'account_deletions', versionKey: false },
);
accountDeletionSchema.index({ userId: 1 }, { unique: true, name: 'user_unique' });
accountDeletionSchema.index({ scheduledFor: 1 }, { name: 'scheduled_for' });

export interface AccountDeletionDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  requestedAt: Date;
  scheduledFor: Date;
  via: DeletionChannel;
  startedAt: Date | null;
}
export const AccountDeletion = model(
  'AccountDeletion',
  accountDeletionSchema,
) as unknown as Model<AccountDeletionDoc>;

/** Single-use links emailed by the public deletion form. Only a keyed hash is stored. */
const deletionLinkSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'deletion_link_tokens', versionKey: false },
);
deletionLinkSchema.index({ tokenHash: 1 }, { unique: true, name: 'token_hash_unique' });
deletionLinkSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_created' });
deletionLinkSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86_400, name: 'expiry_ttl' });

export interface DeletionLinkDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}
export const DeletionLink = model(
  'DeletionLink',
  deletionLinkSchema,
) as unknown as Model<DeletionLinkDoc>;

/**
 * Proof of erasure, kept after the account is gone. No personal data: the user id and email are
 * stored only as keyed hashes (HMAC with a server-side pepper), which can't be reversed, but let
 * us answer "was this account deleted, and when?" for someone who gives us the email again.
 */
const deletionRecordSchema = new Schema(
  {
    subjectHash: { type: String, required: true },
    emailHash: { type: String, required: true },
    requestedAt: { type: Date, required: true },
    scheduledFor: { type: Date, required: true },
    via: { type: String, enum: DELETION_CHANNELS, required: true },
    startedAt: { type: Date, required: true },
    erasedAt: { type: Date, default: null },
  },
  { collection: 'deletion_records', versionKey: false },
);
deletionRecordSchema.index({ subjectHash: 1 }, { unique: true, name: 'subject_unique' });
deletionRecordSchema.index({ emailHash: 1 }, { name: 'email_hash' });

export interface DeletionRecordDoc {
  _id: Types.ObjectId;
  subjectHash: string;
  emailHash: string;
  requestedAt: Date;
  scheduledFor: Date;
  via: DeletionChannel;
  startedAt: Date;
  erasedAt: Date | null;
}
export const DeletionRecord = model(
  'DeletionRecord',
  deletionRecordSchema,
) as unknown as Model<DeletionRecordDoc>;

export const PRIVACY_ACTIONS = [
  'export',
  'deletion_requested',
  'deletion_cancelled',
  'deletion_link_requested',
  'deletion_link_confirmed',
  'erased',
] as const;
export type PrivacyAction = (typeof PRIVACY_ACTIONS)[number];

/**
 * Audit trail of data-rights requests. Keyed by the same pseudonymous subject hash as the
 * deletion record (never the user id), so it survives erasure without identifying anyone.
 */
const privacyAuditSchema = new Schema(
  {
    subjectHash: { type: String, required: true },
    action: { type: String, enum: PRIVACY_ACTIONS, required: true },
    at: { type: Date, required: true },
    channel: { type: String, enum: ['android', 'ios', 'web', 'unknown'], default: 'unknown' },
    ipHash: { type: String },
  },
  { collection: 'privacy_audit_events', versionKey: false },
);
privacyAuditSchema.index({ subjectHash: 1, action: 1, at: -1 }, { name: 'subject_action_at' });
// Three years, pending counsel's retention schedule (docs/privacy.md).
privacyAuditSchema.index({ at: 1 }, { expireAfterSeconds: 3 * 365 * 86_400, name: 'ttl_3y' });

export interface PrivacyAuditDoc {
  _id: Types.ObjectId;
  subjectHash: string;
  action: PrivacyAction;
  at: Date;
  channel: 'android' | 'ios' | 'web' | 'unknown';
  ipHash?: string;
}
export const PrivacyAudit = model(
  'PrivacyAudit',
  privacyAuditSchema,
) as unknown as Model<PrivacyAuditDoc>;
