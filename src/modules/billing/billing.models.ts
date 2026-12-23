import { Schema, model, type Model, type Types } from 'mongoose';
import { PLAN_IDS, type PlanId } from './billing.plans.js';

/**
 * Billing (Phase 9). Index names and options are mirrored by migration 20270101000000-billing.
 *
 * Subscriptions and payments are accounting records: when an account is erased they are kept
 * (tax law requires payment records for years) but unlinked from the person: `userId` is
 * cleared and only a keyed hash remains. Everything else here is deleted with the account.
 */

export const BILLING_PROVIDERS = ['razorpay', 'play'] as const;
export type BillingProvider = (typeof BILLING_PROVIDERS)[number];

/** Normalised subscription state across stores. */
export const SUBSCRIPTION_STATUSES = [
  /** Created, waiting for the first payment or mandate (never entitles). */
  'pending',
  'active',
  /** A renewal failed and is being retried; access continues until graceUntil. */
  'grace',
  /** Retries are over (Play account hold, Razorpay halted); no access. */
  'on_hold',
  'paused',
  /** Won't renew; access continues until currentPeriodEnd. */
  'cancelled',
  'expired',
  /** Replaced by an upgrade or resubscription (Play linkedPurchaseToken). */
  'replaced',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

const subscriptionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    provider: { type: String, enum: BILLING_PROVIDERS, required: true },
    /** Razorpay subscription id (sub_…), or SHA-256 of the Play purchase token. */
    externalId: { type: String, required: true, maxlength: 128 },
    /** Play only: the purchase token (needed to call the Play API). */
    purchaseToken: { type: String, default: null, maxlength: 4_096 },
    planId: { type: String, enum: PLAN_IDS, required: true },
    status: { type: String, enum: SUBSCRIPTION_STATUSES, required: true },
    /** The store's own status, for support (e.g. "halted", "SUBSCRIPTION_STATE_ON_HOLD"). */
    providerStatus: { type: String, required: true, maxlength: 64 },
    currentPeriodStart: { type: Date, default: null },
    currentPeriodEnd: { type: Date, default: null },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    autoRenewing: { type: Boolean, default: false },
    graceUntil: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    /** Play: the token this purchase replaced; and the subscription that replaced this one. */
    linkedExternalId: { type: String, default: null },
    replacedBy: { type: String, default: null },
    acknowledged: { type: Boolean, default: false },
    testPurchase: { type: Boolean, default: false },
    lastSyncedAt: { type: Date, required: true },
    /** Set when the account is erased (userId cleared at the same time). */
    subjectHash: { type: String, default: null },
    erasedAt: { type: Date, default: null },
  },
  { collection: 'subscriptions', timestamps: true, versionKey: false },
);
subscriptionSchema.index(
  { provider: 1, externalId: 1 },
  { unique: true, name: 'provider_external_unique' },
);
subscriptionSchema.index({ userId: 1, status: 1 }, { name: 'user_status' });
subscriptionSchema.index({ status: 1, lastSyncedAt: 1 }, { name: 'status_synced' });

export interface SubscriptionDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId | null;
  provider: BillingProvider;
  externalId: string;
  purchaseToken: string | null;
  planId: PlanId;
  status: SubscriptionStatus;
  providerStatus: string;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  autoRenewing: boolean;
  graceUntil: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  linkedExternalId: string | null;
  replacedBy: string | null;
  acknowledged: boolean;
  testPurchase: boolean;
  lastSyncedAt: Date;
  subjectHash: string | null;
  erasedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export const Subscription = model(
  'Subscription',
  subscriptionSchema,
) as unknown as Model<SubscriptionDoc>;

export const PAYMENT_STATUSES = ['captured', 'failed', 'refunded', 'partially_refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const paymentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    provider: { type: String, enum: BILLING_PROVIDERS, required: true },
    /** Razorpay payment id (pay_…) or Play order id (GPA.…). */
    externalId: { type: String, required: true, maxlength: 128 },
    subscriptionId: { type: Schema.Types.ObjectId, ref: 'Subscription', default: null },
    planId: { type: String, enum: PLAN_IDS, required: true },
    amountPaise: { type: Number, required: true, min: 0 },
    refundedPaise: { type: Number, default: 0, min: 0 },
    currency: { type: String, required: true, maxlength: 3 },
    status: { type: String, enum: PAYMENT_STATUSES, required: true },
    /** upi, card, netbanking, wallet, emandate, play… */
    method: { type: String, default: null, maxlength: 32 },
    /** Short, human reason for a failed payment (from the provider), no card details. */
    failureReason: { type: String, default: null, maxlength: 300 },
    paidAt: { type: Date, required: true },
    /** Our sequential receipt number (NX-YYYY-000001), set for captured payments. */
    receiptNumber: { type: String, default: null, maxlength: 32 },
    subjectHash: { type: String, default: null },
    erasedAt: { type: Date, default: null },
  },
  { collection: 'payments', timestamps: true, versionKey: false },
);
paymentSchema.index(
  { provider: 1, externalId: 1 },
  { unique: true, name: 'provider_external_unique' },
);
paymentSchema.index({ userId: 1, paidAt: -1 }, { name: 'user_paid_at' });
paymentSchema.index(
  { receiptNumber: 1 },
  {
    unique: true,
    name: 'receipt_unique',
    partialFilterExpression: { receiptNumber: { $type: 'string' } },
  },
);

export interface PaymentDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId | null;
  provider: BillingProvider;
  externalId: string;
  subscriptionId: Types.ObjectId | null;
  planId: PlanId;
  amountPaise: number;
  refundedPaise: number;
  currency: string;
  status: PaymentStatus;
  method: string | null;
  failureReason: string | null;
  paidAt: Date;
  receiptNumber: string | null;
  subjectHash: string | null;
  erasedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export const Payment = model('Payment', paymentSchema) as unknown as Model<PaymentDoc>;

/**
 * Webhook and notification deliveries, for de-duplication. No payloads (they carry payer
 * details): only ids and the outcome. Kept 90 days.
 */
const billingEventSchema = new Schema(
  {
    provider: { type: String, enum: BILLING_PROVIDERS, required: true },
    eventId: { type: String, required: true, maxlength: 128 },
    type: { type: String, required: true, maxlength: 80 },
    /** Subscription id (Razorpay) or token hash (Play) the event was about, if any. */
    externalId: { type: String, default: null, maxlength: 128 },
    state: { type: String, enum: ['processing', 'processed', 'ignored', 'failed'], required: true },
    error: { type: String, default: null, maxlength: 500 },
    attempts: { type: Number, default: 1 },
    receivedAt: { type: Date, required: true },
    processedAt: { type: Date, default: null },
  },
  { collection: 'billing_events', versionKey: false },
);
billingEventSchema.index(
  { provider: 1, eventId: 1 },
  { unique: true, name: 'provider_event_unique' },
);
billingEventSchema.index({ receivedAt: 1 }, { expireAfterSeconds: 90 * 86_400, name: 'ttl_90d' });

export interface BillingEventDoc {
  _id: Types.ObjectId;
  provider: BillingProvider;
  eventId: string;
  type: string;
  externalId: string | null;
  state: 'processing' | 'processed' | 'ignored' | 'failed';
  error: string | null;
  attempts: number;
  receivedAt: Date;
  processedAt: Date | null;
}
export const BillingEvent = model(
  'BillingEvent',
  billingEventSchema,
) as unknown as Model<BillingEventDoc>;

/** Premium given by staff (support, testers, partners). Admin UI in Phase 10. */
const grantSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, required: true, maxlength: 300 },
    grantedBy: { type: String, required: true, maxlength: 64 },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'entitlement_grants', versionKey: false },
);
grantSchema.index({ userId: 1, endsAt: -1 }, { name: 'user_ends_at' });

export interface GrantDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  reason: string;
  grantedBy: string;
  startsAt: Date;
  endsAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}
export const EntitlementGrant = model(
  'EntitlementGrant',
  grantSchema,
) as unknown as Model<GrantDoc>;

/**
 * Per-user billing identifiers: the opaque account id sent to Google Play
 * (obfuscatedExternalAccountId), so a Play notification can be matched to its account.
 */
const billingCustomerSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    playAccountId: { type: String, required: true, maxlength: 64 },
    createdAt: { type: Date, required: true },
  },
  { collection: 'billing_customers', versionKey: false },
);
billingCustomerSchema.index({ userId: 1 }, { unique: true, name: 'user_unique' });
billingCustomerSchema.index({ playAccountId: 1 }, { unique: true, name: 'play_account_unique' });

export interface BillingCustomerDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  playAccountId: string;
  createdAt: Date;
}
export const BillingCustomer = model(
  'BillingCustomer',
  billingCustomerSchema,
) as unknown as Model<BillingCustomerDoc>;

/** Rewarded-ad credits, one row per verified AdMob reward (transaction id is unique). */
const adCreditSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    transactionId: { type: String, required: true, maxlength: 128 },
    rewardItem: { type: String, required: true, maxlength: 64 },
    amount: { type: Number, required: true },
    adUnit: { type: String, required: true, maxlength: 64 },
    createdAt: { type: Date, required: true },
  },
  { collection: 'ad_credits', versionKey: false },
);
adCreditSchema.index({ transactionId: 1 }, { unique: true, name: 'transaction_unique' });
adCreditSchema.index({ userId: 1, createdAt: -1 }, { name: 'user_created' });

export interface AdCreditDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  transactionId: string;
  rewardItem: string;
  amount: number;
  adUnit: string;
  createdAt: Date;
}
export const AdCredit = model('AdCredit', adCreditSchema) as unknown as Model<AdCreditDoc>;

/** Sequences (receipt numbers per year). No personal data. */
const counterSchema = new Schema(
  { _id: { type: String, required: true }, seq: { type: Number, required: true } },
  { collection: 'billing_counters', versionKey: false },
);
export const BillingCounter = model('BillingCounter', counterSchema) as unknown as Model<{
  _id: string;
  seq: number;
}>;
