// Phase 6 part 2: coach chat (conversations, messages, plan-change proposals, memories).
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };
const DATE = { bsonType: 'date' };
const NUMBER = { bsonType: ['int', 'double', 'long', 'decimal'] };
const SAFETY_CATEGORY = {
  enum: ['self_harm', 'severe_symptoms', 'pregnancy_warning', 'eating_disorder', 'drug_misuse'],
};

const VALIDATORS = {
  coach_conversations: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'messageCount', 'lastMessageAt', 'createdAt', 'updatedAt'],
      properties: {
        userId: OBJECT_ID,
        title: { bsonType: ['string', 'null'], maxLength: 80 },
        messageCount: { ...NUMBER, minimum: 0 },
        lastMessageAt: DATE,
        createdAt: DATE,
        updatedAt: DATE,
      },
    },
  },
  coach_messages: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'conversationId', 'role', 'content', 'status', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        conversationId: OBJECT_ID,
        role: { enum: ['user', 'assistant'] },
        content: { bsonType: 'string', maxLength: 20000 },
        status: { enum: ['pending', 'complete', 'failed'] },
        clientMessageId: { bsonType: 'string' },
        replyId: OBJECT_ID,
        replyTo: OBJECT_ID,
        safety: {
          bsonType: 'object',
          required: ['action', 'category', 'ruleId'],
          properties: { action: { enum: ['escalate', 'refuse'] }, category: SAFETY_CATEGORY },
        },
        createdAt: DATE,
      },
    },
  },
  coach_proposals: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'userId',
        'conversationId',
        'messageId',
        'kind',
        'change',
        'preview',
        'reason',
        'status',
        'expiresAt',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        userId: OBJECT_ID,
        conversationId: OBJECT_ID,
        messageId: OBJECT_ID,
        kind: { enum: ['targets', 'meal_swap', 'exercise_swap'] },
        change: { bsonType: 'object' },
        preview: { bsonType: 'object' },
        reason: { bsonType: 'string', maxLength: 300 },
        status: { enum: ['pending', 'applying', 'accepted', 'rejected', 'expired', 'stale'] },
        expiresAt: DATE,
        decidedAt: { bsonType: ['date', 'null'] },
        createdAt: DATE,
        updatedAt: DATE,
      },
    },
  },
  coach_memories: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'fact', 'kind', 'key', 'sourceMessageId', 'conversationId', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        fact: { bsonType: 'string', maxLength: 200 },
        kind: { enum: ['preference', 'routine', 'constraint', 'goal', 'other'] },
        key: { bsonType: 'string' },
        sourceMessageId: OBJECT_ID,
        conversationId: OBJECT_ID,
        createdAt: DATE,
      },
    },
  },
};

const INDEXES = {
  coach_conversations: [{ key: { userId: 1, lastMessageAt: -1, _id: -1 }, name: 'user_recent' }],
  coach_messages: [
    { key: { conversationId: 1, createdAt: -1, _id: -1 }, name: 'conversation_recent' },
    {
      key: { conversationId: 1, clientMessageId: 1 },
      name: 'conversation_client_id_unique',
      unique: true,
      partialFilterExpression: { clientMessageId: { $type: 'string' } },
    },
    { key: { userId: 1 }, name: 'user' },
  ],
  coach_proposals: [
    { key: { userId: 1, status: 1, createdAt: -1 }, name: 'user_status_recent' },
    { key: { conversationId: 1 }, name: 'conversation' },
    { key: { expiresAt: 1 }, name: 'ttl_after_expiry_30d', expireAfterSeconds: 30 * 86_400 },
  ],
  coach_memories: [
    { key: { userId: 1, createdAt: -1 }, name: 'user_recent' },
    { key: { userId: 1, key: 1 }, name: 'user_key_unique', unique: true },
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
 * Drops the coach collections, refusing if any conversation exists (users' data: export or
 * delete it first).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of ['coach_conversations', 'coach_messages', 'coach_memories']) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}; export or delete it first.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
