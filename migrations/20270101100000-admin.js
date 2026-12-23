// Phase 10: admin core. Staff MFA state and admin sessions, the append-only audit log, settings
// history, notification campaigns, support tickets, feedback, daily activity and the analytics
// roll-up. Also widens two earlier validators: the 'staff' deletion channel (privacy) and the
// new notification categories (support, announcements, offers).
// Index names and options must match src/modules/admin/admin.models.ts (checked by the tests).

const OBJECT_ID = { bsonType: 'objectId' };
const NULLABLE_ID = { bsonType: ['objectId', 'null'] };
const DATE = { bsonType: 'date' };
const NULLABLE_DATE = { bsonType: ['date', 'null'] };
const NUMBER = { bsonType: ['int', 'double', 'long', 'decimal'] };
const STRING = (max) => ({ bsonType: 'string', maxLength: max });
const NULLABLE_STRING = (max) => ({ bsonType: ['string', 'null'], maxLength: max });
const DAY = { bsonType: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const HASH = { bsonType: 'string', minLength: 64, maxLength: 64 };
const ROLES = ['user', 'support', 'content_manager', 'analyst', 'admin', 'super_admin'];
const TICKET_CATEGORIES = [
  'account',
  'billing',
  'workouts',
  'nutrition',
  'bug',
  'feature_request',
  'privacy',
  'other',
];
const TICKET_STATUSES = ['open', 'pending_user', 'resolved', 'closed'];
const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'];
const LOCALIZED = {
  bsonType: 'object',
  required: ['en'],
  properties: { en: STRING(400), hi: NULLABLE_STRING(400) },
};

const VALIDATORS = {
  staff_security: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId'],
      properties: {
        userId: OBJECT_ID,
        totpSecret: { bsonType: ['string', 'null'] },
        totpConfirmedAt: NULLABLE_DATE,
        lastTotpStep: NUMBER,
        recoveryCodes: {
          bsonType: 'array',
          maxItems: 20,
          items: {
            bsonType: 'object',
            required: ['hash'],
            properties: { hash: HASH, usedAt: NULLABLE_DATE },
          },
        },
        passwordChangeRequired: { bsonType: 'bool' },
      },
    },
  },
  admin_sessions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['sessionId', 'userId', 'amr', 'mfaAt', 'lastActivityAt', 'absoluteExpiresAt'],
      properties: {
        sessionId: OBJECT_ID,
        userId: OBJECT_ID,
        amr: { bsonType: 'array', items: { enum: ['pwd', 'otp', 'recovery'] } },
        mfaAt: DATE,
        stepUpAt: NULLABLE_DATE,
        lastActivityAt: DATE,
        absoluteExpiresAt: DATE,
      },
    },
  },
  staff_invites: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['email', 'role', 'tokenHash', 'invitedBy', 'expiresAt', 'createdAt'],
      properties: {
        email: STRING(254),
        role: { enum: ROLES },
        tokenHash: HASH,
        invitedBy: OBJECT_ID,
        expiresAt: DATE,
        acceptedAt: NULLABLE_DATE,
        createdAt: DATE,
      },
    },
  },
  audit_log: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['seq', 'at', 'actorRole', 'action', 'targetType', 'prevHash', 'hash'],
      properties: {
        seq: NUMBER,
        at: DATE,
        actorId: NULLABLE_ID,
        actorRole: STRING(40),
        action: STRING(80),
        targetType: STRING(40),
        targetId: NULLABLE_STRING(120),
        reason: NULLABLE_STRING(500),
        requestId: NULLABLE_STRING(100),
        ipHash: NULLABLE_STRING(64),
        changes: { bsonType: ['object', 'null'] },
        prevHash: HASH,
        hash: HASH,
      },
    },
  },
  system_config_history: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['key', 'version', 'updatedBy', 'at'],
      properties: {
        key: STRING(120),
        version: NUMBER,
        updatedBy: STRING(64),
        reason: NULLABLE_STRING(500),
        at: DATE,
      },
    },
  },
  notification_campaigns: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['name', 'title', 'body', 'promotional', 'push', 'status', 'createdBy'],
      properties: {
        name: STRING(120),
        title: LOCALIZED,
        body: LOCALIZED,
        link: NULLABLE_STRING(300),
        promotional: { bsonType: 'bool' },
        push: { bsonType: 'bool' },
        segment: {
          bsonType: 'object',
          properties: {
            tiers: { bsonType: 'array', items: { enum: ['free', 'premium'] } },
            locales: { bsonType: 'array', items: { enum: ['en', 'hi'] } },
            inactiveDays: { bsonType: ['int', 'double', 'long', 'null'] },
            onboardingIncomplete: { bsonType: 'bool' },
          },
        },
        status: { enum: CAMPAIGN_STATUSES },
        scheduledFor: NULLABLE_DATE,
        startedAt: NULLABLE_DATE,
        finishedAt: NULLABLE_DATE,
        cursor: NULLABLE_ID,
        createdBy: OBJECT_ID,
        error: NULLABLE_STRING(300),
      },
    },
  },
  support_tickets: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'userId',
        'number',
        'subject',
        'category',
        'status',
        'lastMessageAt',
        'lastAuthor',
      ],
      properties: {
        userId: OBJECT_ID,
        number: NUMBER,
        subject: STRING(200),
        category: { enum: TICKET_CATEGORIES },
        status: { enum: TICKET_STATUSES },
        assigneeId: NULLABLE_ID,
        messages: {
          bsonType: 'array',
          maxItems: 200,
          items: {
            bsonType: 'object',
            required: ['author', 'body', 'at'],
            properties: {
              author: { enum: ['user', 'staff'] },
              staffId: NULLABLE_ID,
              body: STRING(5000),
              internal: { bsonType: 'bool' },
              at: DATE,
            },
          },
        },
        lastMessageAt: DATE,
        lastAuthor: { enum: ['user', 'staff'] },
      },
    },
  },
  feedback: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'rating', 'createdAt'],
      properties: {
        userId: OBJECT_ID,
        rating: { ...NUMBER, minimum: 1, maximum: 5 },
        message: NULLABLE_STRING(2000),
        screen: NULLABLE_STRING(60),
        appVersion: NULLABLE_STRING(32),
        platform: NULLABLE_STRING(16),
        createdAt: DATE,
      },
    },
  },
  activity_days: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'day', 'at'],
      additionalProperties: false,
      properties: { _id: OBJECT_ID, userId: OBJECT_ID, day: DAY, at: DATE },
    },
  },
  analytics_daily: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['day', 'metrics', 'computedAt'],
      // Aggregates only: no user ids can be stored here.
      additionalProperties: false,
      properties: {
        _id: OBJECT_ID,
        day: DAY,
        metrics: { bsonType: 'object', additionalProperties: NUMBER },
        computedAt: DATE,
      },
    },
  },
  admin_counters: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'value'],
      properties: { _id: { bsonType: 'string' }, value: NUMBER },
    },
  },
};

const INDEXES = {
  staff_security: [{ key: { userId: 1 }, name: 'user_unique', unique: true }],
  admin_sessions: [
    { key: { sessionId: 1 }, name: 'session_unique', unique: true },
    { key: { userId: 1 }, name: 'user_1' },
    { key: { absoluteExpiresAt: 1 }, name: 'absolute_ttl', expireAfterSeconds: 0 },
  ],
  staff_invites: [
    { key: { tokenHash: 1 }, name: 'token_unique', unique: true },
    { key: { expiresAt: 1 }, name: 'expiry_ttl', expireAfterSeconds: 7 * 86_400 },
  ],
  audit_log: [
    { key: { seq: 1 }, name: 'seq_unique', unique: true },
    { key: { actorId: 1, at: -1 }, name: 'actor_at' },
    { key: { targetType: 1, targetId: 1, at: -1 }, name: 'target_at' },
    { key: { action: 1, at: -1 }, name: 'action_at' },
  ],
  system_config_history: [
    { key: { key: 1, version: -1 }, name: 'key_version_unique', unique: true },
  ],
  notification_campaigns: [
    { key: { status: 1, scheduledFor: 1 }, name: 'status_scheduled' },
    { key: { createdAt: -1 }, name: 'created_desc' },
  ],
  support_tickets: [
    { key: { userId: 1, lastMessageAt: -1 }, name: 'user_recent' },
    { key: { status: 1, lastMessageAt: -1 }, name: 'status_recent' },
    { key: { assigneeId: 1, status: 1 }, name: 'assignee_status' },
    { key: { number: 1 }, name: 'number_unique', unique: true },
  ],
  feedback: [
    { key: { createdAt: -1 }, name: 'created_desc' },
    { key: { userId: 1, createdAt: -1 }, name: 'user_created' },
  ],
  activity_days: [
    { key: { userId: 1, day: 1 }, name: 'user_day_unique', unique: true },
    { key: { day: 1 }, name: 'day_1' },
    { key: { at: 1 }, name: 'ttl_400d', expireAfterSeconds: 400 * 86_400 },
  ],
  analytics_daily: [{ key: { day: 1 }, name: 'day_unique', unique: true }],
  admin_counters: [],
};

const DELETION_CHANNELS = ['app', 'web_link', 'staff'];
const NEW_CATEGORIES = ['support', 'announcements', 'offers'];

/** Reads a collection's current $jsonSchema (or null when it has none). */
async function schemaOf(db, name) {
  const [info] = await db.listCollections({ name }).toArray();
  return info?.options?.validator?.$jsonSchema ?? null;
}

async function setSchema(db, name, schema) {
  await db.command({
    collMod: name,
    validator: { $jsonSchema: schema },
    validationLevel: 'strict',
  });
}

/** Deletion channels: add 'staff' (support schedules deletion on the user's behalf). */
async function widenDeletionChannels(db, channels) {
  for (const name of ['account_deletions', 'deletion_records']) {
    const schema = await schemaOf(db, name);
    if (!schema?.properties?.via) continue;
    schema.properties.via = { enum: channels };
    await setSchema(db, name, schema);
  }
}

/** Notification categories: add the admin ones to the inbox and preference validators. */
async function widenNotificationCategories(db, add) {
  const notifications = await schemaOf(db, 'notifications');
  if (notifications?.properties?.category?.enum) {
    const current = notifications.properties.category.enum.filter(
      (c) => !NEW_CATEGORIES.includes(c),
    );
    notifications.properties.category = { enum: [...current, ...add] };
    await setSchema(db, 'notifications', notifications);
  }
  const prefs = await schemaOf(db, 'notification_preferences');
  const props = prefs?.properties?.categories?.properties;
  if (props) {
    const template = Object.values(props)[0];
    // Not required: documents written before this migration don't have them (defaults apply).
    prefs.properties.categories.properties = {
      ...Object.fromEntries(Object.entries(props).filter(([c]) => !NEW_CATEGORIES.includes(c))),
      ...Object.fromEntries(add.map((c) => [c, template])),
    };
    await setSchema(db, 'notification_preferences', prefs);
  }
}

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
  await widenDeletionChannels(db, DELETION_CHANNELS);
  await widenNotificationCategories(db, NEW_CATEGORIES);
};

/**
 * Drops the admin collections, refusing while the audit log has entries (it is append-only
 * evidence) or any support ticket exists.
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of ['audit_log', 'support_tickets']) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists && (await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
  await widenDeletionChannels(db, ['app', 'web_link']);
  await widenNotificationCategories(db, []);
};
