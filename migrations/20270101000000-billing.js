// Phase 9: billing (Razorpay web subscriptions, Google Play subscriptions, staff grants),
// payment records and receipts, webhook de-duplication, rewarded-ad credits.
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };
const NULLABLE_OBJECT_ID = { bsonType: ['objectId', 'null'] };
const DATE = { bsonType: 'date' };
const PROVIDERS = { enum: ['razorpay', 'play'] };
const PLANS = { enum: ['premium_monthly', 'premium_yearly'] };

const VALIDATORS = {
  subscriptions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['provider', 'externalId', 'planId', 'status', 'providerStatus', 'lastSyncedAt'],
      properties: {
        userId: NULLABLE_OBJECT_ID,
        provider: PROVIDERS,
        externalId: { bsonType: 'string', maxLength: 128 },
        planId: PLANS,
        status: {
          enum: [
            'pending',
            'active',
            'grace',
            'on_hold',
            'paused',
            'cancelled',
            'expired',
            'replaced',
          ],
        },
        lastSyncedAt: DATE,
      },
    },
  },
  payments: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['provider', 'externalId', 'planId', 'amountPaise', 'currency', 'status', 'paidAt'],
      properties: {
        userId: NULLABLE_OBJECT_ID,
        provider: PROVIDERS,
        externalId: { bsonType: 'string', maxLength: 128 },
        planId: PLANS,
        amountPaise: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        status: { enum: ['captured', 'failed', 'refunded', 'partially_refunded'] },
        paidAt: DATE,
      },
    },
  },
  billing_events: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['provider', 'eventId', 'type', 'state', 'receivedAt'],
      properties: {
        provider: PROVIDERS,
        eventId: { bsonType: 'string', maxLength: 128 },
        state: { enum: ['processing', 'processed', 'ignored', 'failed'] },
        receivedAt: DATE,
      },
    },
  },
  entitlement_grants: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'reason', 'grantedBy', 'startsAt', 'endsAt', 'createdAt'],
      properties: { userId: OBJECT_ID, startsAt: DATE, endsAt: DATE, createdAt: DATE },
    },
  },
  billing_customers: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'playAccountId', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        playAccountId: { bsonType: 'string', maxLength: 64 },
        createdAt: DATE,
      },
    },
  },
  ad_credits: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'transactionId', 'rewardItem', 'amount', 'adUnit', 'createdAt'],
      properties: { userId: OBJECT_ID, createdAt: DATE },
    },
  },
  billing_counters: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'seq'],
      properties: { _id: { bsonType: 'string' }, seq: { bsonType: ['int', 'long', 'double'] } },
    },
  },
};

const INDEXES = {
  subscriptions: [
    { key: { provider: 1, externalId: 1 }, name: 'provider_external_unique', unique: true },
    { key: { userId: 1, status: 1 }, name: 'user_status' },
    { key: { status: 1, lastSyncedAt: 1 }, name: 'status_synced' },
  ],
  payments: [
    { key: { provider: 1, externalId: 1 }, name: 'provider_external_unique', unique: true },
    { key: { userId: 1, paidAt: -1 }, name: 'user_paid_at' },
    {
      key: { receiptNumber: 1 },
      name: 'receipt_unique',
      unique: true,
      partialFilterExpression: { receiptNumber: { $type: 'string' } },
    },
  ],
  billing_events: [
    { key: { provider: 1, eventId: 1 }, name: 'provider_event_unique', unique: true },
    { key: { receivedAt: 1 }, name: 'ttl_90d', expireAfterSeconds: 90 * 86_400 },
  ],
  entitlement_grants: [{ key: { userId: 1, endsAt: -1 }, name: 'user_ends_at' }],
  billing_customers: [
    { key: { userId: 1 }, name: 'user_unique', unique: true },
    { key: { playAccountId: 1 }, name: 'play_account_unique', unique: true },
  ],
  ad_credits: [
    { key: { transactionId: 1 }, name: 'transaction_unique', unique: true },
    { key: { userId: 1, createdAt: -1 }, name: 'user_created' },
  ],
  billing_counters: [],
};

/**
 * @param {import('mongodb').Db} db
 */
export const up = async (db) => {
  for (const [name, validator] of Object.entries(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) {
      await db.command({ collMod: name, validator, validationLevel: 'strict' });
    } else {
      await db.createCollection(name, { validator, validationLevel: 'strict' });
    }
    if (INDEXES[name].length) await db.collection(name).createIndexes(INDEXES[name]);
  }
};

/**
 * Drops the billing collections, refusing while any payment or subscription exists (accounting
 * records must be kept).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of ['payments', 'subscriptions']) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
