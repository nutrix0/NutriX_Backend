// Phase 2: accounts, sessions, one-time codes, consent ledger, profiles and encrypted health data.
// Index names and options must match the Mongoose models (checked by test/integration/mongo.test.ts).

/** @type {{ name: string, validator?: object, indexes: { key: object, options: object }[] }[]} */
export const COLLECTIONS = [
  {
    name: 'users',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['email', 'role', 'status', 'dob'],
        properties: {
          email: { bsonType: 'string', maxLength: 254 },
          role: { bsonType: 'string' },
          status: { enum: ['active', 'suspended', 'pending_deletion'] },
          dob: { bsonType: 'date' },
        },
      },
    },
    indexes: [
      { key: { email: 1 }, options: { unique: true, name: 'email_1' } },
      {
        key: { 'authProviders.provider': 1, 'authProviders.providerUserId': 1 },
        options: {
          unique: true,
          name: 'auth_provider_unique',
          partialFilterExpression: { 'authProviders.providerUserId': { $type: 'string' } },
        },
      },
    ],
  },
  {
    name: 'sessions',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['userId', 'currentTokenHash', 'expiresAt', 'absoluteExpiresAt'],
        properties: {
          userId: { bsonType: 'objectId' },
          currentTokenHash: { bsonType: 'string', minLength: 64, maxLength: 64 },
        },
      },
    },
    indexes: [
      { key: { currentTokenHash: 1 }, options: { unique: true, name: 'current_token_hash_1' } },
      { key: { previousTokenHashes: 1 }, options: { name: 'previous_token_hashes_1' } },
      { key: { userId: 1, revokedAt: 1 }, options: { name: 'user_revoked_1' } },
      {
        key: { absoluteExpiresAt: 1 },
        options: { expireAfterSeconds: 86_400, name: 'absolute_expiry_ttl' },
      },
    ],
  },
  {
    name: 'auth_codes',
    indexes: [
      { key: { userId: 1, purpose: 1, createdAt: -1 }, options: { name: 'user_purpose_created' } },
      { key: { expiresAt: 1 }, options: { expireAfterSeconds: 3_600, name: 'expiry_ttl' } },
    ],
  },
  {
    name: 'consents',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['userId', 'purpose', 'granted', 'noticeVersion'],
        properties: { userId: { bsonType: 'objectId' }, granted: { bsonType: 'bool' } },
      },
    },
    indexes: [
      { key: { userId: 1, purpose: 1, createdAt: -1 }, options: { name: 'user_purpose_created' } },
    ],
  },
  {
    name: 'profiles',
    indexes: [{ key: { userId: 1 }, options: { unique: true, name: 'user_1' } }],
  },
  {
    name: 'user_keys',
    indexes: [{ key: { userId: 1 }, options: { unique: true, name: 'user_1' } }],
  },
  {
    name: 'health_profiles',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['userId', 'answersEnc'],
        properties: {
          // Health answers must only ever be stored encrypted.
          answersEnc: { bsonType: 'string', pattern: '^v1\\.' },
          answers: { not: {} },
        },
      },
    },
    indexes: [{ key: { userId: 1 }, options: { unique: true, name: 'user_1' } }],
  },
];

/**
 * @param {import('mongodb').Db} db
 */
export const up = async (db) => {
  for (const { name, validator, indexes } of COLLECTIONS) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (!exists) {
      await db.createCollection(name, validator ? { validator, validationLevel: 'strict' } : {});
    } else if (validator) {
      await db.command({ collMod: name, validator, validationLevel: 'strict' });
    }
    for (const { key, options } of indexes) {
      await db.collection(name).createIndex(key, options);
    }
  }
};

/**
 * Drops these collections only while they're empty: never deletes user data.
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const { name } of [...COLLECTIONS].reverse()) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (!exists) continue;
    const count = await db.collection(name).estimatedDocumentCount();
    if (count > 0) {
      throw new Error(`refusing to drop "${name}": it contains ${count} documents`);
    }
    await db.collection(name).drop();
  }
};
