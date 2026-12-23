// Phase 4: exercise library, workout plans, logged sessions, personal records, idempotency keys.
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };

const VALIDATORS = {
  exercises: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['slug', 'name', 'primaryMuscles', 'movementPattern', 'trackingType', 'status'],
      properties: {
        slug: { bsonType: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' },
        name: { bsonType: 'object', required: ['en'] },
        difficulty: { bsonType: ['int', 'double', 'long'], minimum: 1, maximum: 5 },
        status: { enum: ['draft', 'published'] },
      },
    },
  },
  workout_plans: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'status', 'source', 'startLocalDate', 'days', 'schedule', 'version'],
      properties: {
        userId: OBJECT_ID,
        status: { enum: ['draft', 'active', 'archived'] },
        source: { enum: ['template', 'custom', 'ai', 'ai_adjusted'] },
        startLocalDate: { bsonType: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        days: { bsonType: 'array', maxItems: 7 },
        schedule: { bsonType: 'array', maxItems: 7 },
      },
    },
  },
  workout_sessions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'clientId', 'localDate', 'startedAt', 'status', 'totals'],
      properties: {
        userId: OBJECT_ID,
        clientId: { bsonType: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
        localDate: { bsonType: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        startedAt: { bsonType: 'date' },
        status: { enum: ['in_progress', 'completed', 'abandoned'] },
        exercises: { bsonType: 'array', maxItems: 40 },
      },
    },
  },
  personal_records: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'exerciseId', 'type', 'value', 'sessionId', 'achievedAt'],
      properties: { userId: OBJECT_ID, exerciseId: OBJECT_ID, sessionId: OBJECT_ID },
    },
  },
  idempotency_keys: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'key', 'requestHash', 'state', 'createdAt'],
      properties: { state: { enum: ['pending', 'done'] }, createdAt: { bsonType: 'date' } },
    },
  },
};

const INDEXES = {
  exercises: [
    { key: { slug: 1 }, name: 'slug_unique', unique: true },
    { key: { status: 1, movementPattern: 1 }, name: 'status_pattern' },
    { key: { primaryMuscles: 1 }, name: 'primary_muscles' },
    { key: { contraindicationTags: 1 }, name: 'contraindication_tags' },
    {
      key: { 'name.en': 'text', 'name.hi': 'text', aliases: 'text' },
      name: 'exercise_text',
      default_language: 'none',
    },
  ],
  workout_plans: [
    { key: { userId: 1, status: 1, updatedAt: -1 }, name: 'user_status' },
    {
      key: { userId: 1 },
      name: 'one_active_per_user',
      unique: true,
      partialFilterExpression: { status: 'active' },
    },
  ],
  workout_sessions: [
    { key: { userId: 1, clientId: 1 }, name: 'user_client_id', unique: true },
    { key: { userId: 1, localDate: -1 }, name: 'user_local_date' },
    { key: { userId: 1, 'exercises.exerciseId': 1, startedAt: -1 }, name: 'user_exercise_started' },
  ],
  personal_records: [
    {
      key: { userId: 1, exerciseId: 1, type: 1, achievedAt: -1 },
      name: 'user_exercise_type_achieved',
    },
  ],
  idempotency_keys: [
    { key: { userId: 1, key: 1 }, name: 'user_key_unique', unique: true },
    { key: { createdAt: 1 }, name: 'ttl_24h', expireAfterSeconds: 86_400 },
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
    if (name === 'exercises') {
      // An early draft declared {status, location, equipment}; MongoDB cannot index two arrays.
      const existing = await db.collection(name).indexes();
      if (existing.some((i) => i.name === 'status_location_equipment')) {
        await db.collection(name).dropIndex('status_location_equipment');
      }
    }
    await db.collection(name).createIndexes(INDEXES[name]);
  }
};

/**
 * Drops the new collections, refusing if any holds user data (exercise content can be re-imported).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of ['workout_plans', 'workout_sessions', 'personal_records']) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}; export or delete it first.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
