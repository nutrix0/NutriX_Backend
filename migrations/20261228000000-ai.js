// Phase 6: AI usage ledger and plan generation jobs.
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };
const NUMBER = { bsonType: ['int', 'double', 'long', 'decimal'] };
const FEATURE = { enum: ['meal_plan', 'workout_plan', 'coach_chat'] };
const FALLBACK_REASON = {
  enum: [
    'ai_unavailable',
    'budget_exhausted',
    'screening_no_ai',
    'refused',
    'provider_error',
    'validation_failed',
  ],
};

const VALIDATORS = {
  ai_usage: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'userId',
        'feature',
        'requestedModel',
        'model',
        'promptVersion',
        'outcome',
        'inputTokens',
        'outputTokens',
        'cacheCreationInputTokens',
        'cacheReadInputTokens',
        'costMicroUsd',
        'latencyMs',
        'createdAt',
      ],
      properties: {
        userId: OBJECT_ID,
        feature: FEATURE,
        outcome: {
          enum: [
            'ok',
            'not_configured',
            'budget_exhausted',
            'refused',
            'max_tokens',
            'invalid_output',
            'timeout',
            'rate_limited',
            'provider_error',
          ],
        },
        inputTokens: { ...NUMBER, minimum: 0 },
        outputTokens: { ...NUMBER, minimum: 0 },
        cacheCreationInputTokens: { ...NUMBER, minimum: 0 },
        cacheReadInputTokens: { ...NUMBER, minimum: 0 },
        costMicroUsd: { ...NUMBER, minimum: 0 },
        latencyMs: { ...NUMBER, minimum: 0 },
        createdAt: { bsonType: 'date' },
      },
    },
  },
  ai_jobs: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'userId',
        'kind',
        'status',
        'stage',
        'progress',
        'quotaConsumed',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        userId: OBJECT_ID,
        kind: { enum: ['meal_plan', 'workout_plan'] },
        status: { enum: ['queued', 'running', 'succeeded', 'failed'] },
        stage: {
          enum: ['queued', 'preparing', 'generating', 'repairing', 'escalating', 'saving', 'done'],
        },
        progress: { ...NUMBER, minimum: 0, maximum: 100 },
        forcedFallback: FALLBACK_REASON,
        quotaConsumed: { bsonType: 'bool' },
        result: {
          bsonType: 'object',
          required: ['planId', 'mode', 'attempts'],
          properties: {
            planId: OBJECT_ID,
            mode: { enum: ['ai', 'template'] },
            fallbackReason: FALLBACK_REASON,
          },
        },
        createdAt: { bsonType: 'date' },
        updatedAt: { bsonType: 'date' },
      },
    },
  },
};

const INDEXES = {
  ai_usage: [
    { key: { userId: 1, createdAt: -1 }, name: 'user_created' },
    { key: { feature: 1, createdAt: -1 }, name: 'feature_created' },
    { key: { createdAt: 1 }, name: 'ttl_400d', expireAfterSeconds: 400 * 86_400 },
  ],
  ai_jobs: [
    { key: { userId: 1, createdAt: -1 }, name: 'user_created' },
    { key: { createdAt: 1 }, name: 'ttl_30d', expireAfterSeconds: 30 * 86_400 },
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
 * Drops the AI collections, refusing if the usage ledger holds records (export them first).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  if ((await db.collection('ai_usage').estimatedDocumentCount()) > 0) {
    throw new Error('Refusing to drop non-empty collection ai_usage; export or delete it first.');
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
