// Phase 7: progress tracking (body metrics, sleep, steps), badges, weekly reports and
// notifications (push tokens, preferences, inbox).
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };
const DATE = { bsonType: 'date' };
const NUMBER = { bsonType: ['int', 'double', 'long', 'decimal'] };
const LOCAL_DATE = { bsonType: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const SOURCE = { enum: ['manual', 'health_connect'] };
const HHMM = { bsonType: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' };
const CATEGORIES = [
  'workout_reminder',
  'meal_logging_reminder',
  'water_reminder',
  'weekly_report',
  'achievements',
  'coach',
];
const range = (min, max) => ({ ...NUMBER, minimum: min, maximum: max });
const LOCALIZED = {
  bsonType: 'object',
  required: ['en', 'hi'],
  properties: { en: { bsonType: 'string' }, hi: { bsonType: 'string' } },
};
const SYNCED = ['deleted', 'clientUpdatedAt', 'payloadHash', 'createdAt', 'updatedAt'];
const SYNCED_PROPS = {
  deleted: { bsonType: 'bool' },
  clientUpdatedAt: DATE,
  payloadHash: { bsonType: 'string' },
  createdAt: DATE,
  updatedAt: DATE,
};

const VALIDATORS = {
  body_metrics: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'clientId', 'measuredAt', 'localDate', 'source', ...SYNCED],
      properties: {
        userId: OBJECT_ID,
        clientId: { bsonType: 'string', minLength: 26, maxLength: 26 },
        measuredAt: DATE,
        localDate: LOCAL_DATE,
        weightKg: range(30, 300),
        waistCm: range(40, 200),
        chestCm: range(50, 200),
        armCm: range(15, 70),
        hipCm: range(50, 200),
        thighCm: range(25, 120),
        neckCm: range(20, 70),
        bodyFatPct: range(3, 70),
        note: { bsonType: 'string', maxLength: 280 },
        source: SOURCE,
        ...SYNCED_PROPS,
      },
    },
  },
  sleep_logs: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'clientId', 'localDate', 'hours', 'source', ...SYNCED],
      properties: {
        userId: OBJECT_ID,
        clientId: { bsonType: 'string', minLength: 26, maxLength: 26 },
        localDate: LOCAL_DATE,
        hours: range(0.5, 16),
        quality: range(1, 5),
        bedAt: DATE,
        wakeAt: DATE,
        source: SOURCE,
        ...SYNCED_PROPS,
      },
    },
  },
  step_logs: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'localDate', 'source', 'count', ...SYNCED],
      properties: {
        userId: OBJECT_ID,
        localDate: LOCAL_DATE,
        source: SOURCE,
        count: range(0, 100_000),
        ...SYNCED_PROPS,
      },
    },
  },
  achievements: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'code',
        'category',
        'metric',
        'threshold',
        'icon',
        'order',
        'title',
        'description',
        'active',
        'contentHash',
      ],
      properties: {
        code: { bsonType: 'string', pattern: '^[a-z0-9_]{3,40}$' },
        category: { bsonType: 'string' },
        metric: { bsonType: 'string' },
        threshold: { ...NUMBER, minimum: 0 },
        icon: { bsonType: 'string' },
        order: NUMBER,
        title: LOCALIZED,
        description: LOCALIZED,
        active: { bsonType: 'bool' },
        contentHash: { bsonType: 'string' },
      },
    },
  },
  user_achievements: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'code', 'earnedAt', 'value', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        code: { bsonType: 'string' },
        earnedAt: DATE,
        value: NUMBER,
        createdAt: DATE,
      },
    },
  },
  weekly_reports: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'weekStart', 'weekEnd', 'summary', 'engineVersion', 'generatedAt'],
      properties: {
        userId: OBJECT_ID,
        weekStart: LOCAL_DATE,
        weekEnd: LOCAL_DATE,
        summary: { bsonType: 'object' },
        headline: { bsonType: ['object', 'null'] },
        engineVersion: { bsonType: 'string' },
        generatedAt: DATE,
      },
    },
  },
  push_tokens: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'token', 'platform', 'lastSeenAt'],
      properties: {
        userId: OBJECT_ID,
        token: { bsonType: 'string', maxLength: 250 },
        platform: { enum: ['android', 'ios'] },
        lastSeenAt: DATE,
      },
    },
  },
  notification_preferences: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'categories', 'quietHours'],
      properties: {
        userId: OBJECT_ID,
        categories: {
          bsonType: 'object',
          required: CATEGORIES,
          properties: Object.fromEntries(
            CATEGORIES.map((c) => [
              c,
              {
                bsonType: 'object',
                required: ['enabled', 'push'],
                properties: {
                  enabled: { bsonType: 'bool' },
                  push: { bsonType: 'bool' },
                  time: { oneOf: [HHMM, { bsonType: 'null' }] },
                },
              },
            ]),
          ),
        },
        quietHours: {
          bsonType: 'object',
          required: ['start', 'end'],
          properties: { start: HHMM, end: HHMM },
        },
      },
    },
  },
  notifications: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'category', 'code', 'push', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        category: { enum: CATEGORIES },
        code: { bsonType: 'string' },
        params: { bsonType: 'object' },
        link: { bsonType: 'string' },
        dedupKey: { bsonType: 'string' },
        readAt: DATE,
        push: { enum: ['none', 'deferred', 'sent', 'failed', 'skipped'] },
        pushedAt: DATE,
        createdAt: DATE,
      },
    },
  },
};

const INDEXES = {
  body_metrics: [
    { key: { userId: 1, clientId: 1 }, name: 'user_client_id', unique: true },
    { key: { userId: 1, measuredAt: -1 }, name: 'user_measured' },
    { key: { userId: 1, localDate: -1 }, name: 'user_local_date' },
  ],
  sleep_logs: [
    { key: { userId: 1, clientId: 1 }, name: 'user_client_id', unique: true },
    { key: { userId: 1, localDate: -1 }, name: 'user_local_date' },
  ],
  step_logs: [
    { key: { userId: 1, localDate: -1, source: 1 }, name: 'user_date_source', unique: true },
  ],
  achievements: [{ key: { code: 1 }, name: 'code_unique', unique: true }],
  user_achievements: [
    { key: { userId: 1, code: 1 }, name: 'user_code_unique', unique: true },
    { key: { userId: 1, earnedAt: -1 }, name: 'user_earned' },
  ],
  weekly_reports: [{ key: { userId: 1, weekStart: -1 }, name: 'user_week_unique', unique: true }],
  push_tokens: [
    { key: { token: 1 }, name: 'token_unique', unique: true },
    { key: { userId: 1 }, name: 'user' },
  ],
  notification_preferences: [{ key: { userId: 1 }, name: 'user_unique', unique: true }],
  notifications: [
    { key: { userId: 1, createdAt: -1, _id: -1 }, name: 'user_recent' },
    { key: { userId: 1, readAt: 1 }, name: 'user_unread' },
    {
      key: { dedupKey: 1 },
      name: 'dedup_unique',
      unique: true,
      partialFilterExpression: { dedupKey: { $type: 'string' } },
    },
    {
      key: { push: 1, createdAt: 1 },
      name: 'push_deferred',
      partialFilterExpression: { push: 'deferred' },
    },
    { key: { createdAt: 1 }, name: 'ttl_180d', expireAfterSeconds: 180 * 86_400 },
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
 * Drops the progress collections, refusing while users' logs or reports exist (export or
 * delete them first). Badge definitions are content and are dropped with the rest.
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of [
    'body_metrics',
    'sleep_logs',
    'step_logs',
    'weekly_reports',
    'user_achievements',
    'notifications',
  ]) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}; export or delete it first.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
