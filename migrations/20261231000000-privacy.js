// Phase 8: privacy (DPDP data rights): scheduled account deletions, single-use deletion links,
// proof-of-erasure records and the data-rights audit trail.
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };
const DATE = { bsonType: 'date' };
const NULLABLE_DATE = { bsonType: ['date', 'null'] };
const CHANNELS = { enum: ['app', 'web_link'] };
const HASH = { bsonType: 'string', minLength: 64, maxLength: 64 };

const VALIDATORS = {
  account_deletions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'requestedAt', 'scheduledFor', 'via'],
      properties: {
        userId: OBJECT_ID,
        requestedAt: DATE,
        scheduledFor: DATE,
        via: CHANNELS,
        startedAt: NULLABLE_DATE,
      },
    },
  },
  deletion_link_tokens: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'tokenHash', 'expiresAt', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        tokenHash: HASH,
        expiresAt: DATE,
        consumedAt: NULLABLE_DATE,
        createdAt: DATE,
      },
    },
  },
  deletion_records: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['subjectHash', 'emailHash', 'requestedAt', 'scheduledFor', 'via', 'startedAt'],
      // Proof of erasure must never carry identifiers: only these fields are allowed.
      additionalProperties: false,
      properties: {
        _id: OBJECT_ID,
        subjectHash: HASH,
        emailHash: { bsonType: 'string', maxLength: 64 },
        requestedAt: DATE,
        scheduledFor: DATE,
        via: CHANNELS,
        startedAt: DATE,
        erasedAt: NULLABLE_DATE,
      },
    },
  },
  privacy_audit_events: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['subjectHash', 'action', 'at'],
      additionalProperties: false,
      properties: {
        _id: OBJECT_ID,
        subjectHash: HASH,
        action: {
          enum: [
            'export',
            'deletion_requested',
            'deletion_cancelled',
            'deletion_link_requested',
            'deletion_link_confirmed',
            'erased',
          ],
        },
        at: DATE,
        channel: { enum: ['android', 'ios', 'web', 'unknown'] },
        ipHash: HASH,
      },
    },
  },
};

const INDEXES = {
  account_deletions: [
    { key: { userId: 1 }, name: 'user_unique', unique: true },
    { key: { scheduledFor: 1 }, name: 'scheduled_for' },
  ],
  deletion_link_tokens: [
    { key: { tokenHash: 1 }, name: 'token_hash_unique', unique: true },
    { key: { userId: 1, createdAt: -1 }, name: 'user_created' },
    { key: { expiresAt: 1 }, name: 'expiry_ttl', expireAfterSeconds: 86_400 },
  ],
  deletion_records: [
    { key: { subjectHash: 1 }, name: 'subject_unique', unique: true },
    { key: { emailHash: 1 }, name: 'email_hash' },
  ],
  privacy_audit_events: [
    { key: { subjectHash: 1, action: 1, at: -1 }, name: 'subject_action_at' },
    { key: { at: 1 }, name: 'ttl_3y', expireAfterSeconds: 3 * 365 * 86_400 },
  ],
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
    await db.collection(name).createIndexes(INDEXES[name]);
  }
};

/**
 * Drops the privacy collections, refusing while deletions are scheduled or proof-of-erasure
 * records exist (they must be kept).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of ['account_deletions', 'deletion_records']) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
