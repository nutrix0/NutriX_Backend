// Creates `system_config` with its unique key index and seeds the public app-config defaults.
// Defaults must match APP_CONFIG_DEFAULTS in src/modules/system/system-config.service.ts
// (enforced by test/integration/migrations.test.ts).

const COLLECTION = 'system_config';

const DEFAULTS = [
  {
    key: 'app.android.minVersion',
    value: '1.0.0',
    description: 'Android builds below this version must update before use.',
  },
  {
    key: 'app.android.latestVersion',
    value: '1.0.0',
    description: 'Android builds below this version may show an optional update prompt.',
  },
  {
    key: 'app.maintenance',
    value: { enabled: false, message: null },
    description: 'Maintenance banner. message is { en, hi? } or null.',
  },
];

/**
 * @param {import('mongodb').Db} db
 */
export const up = async (db) => {
  const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
  if (!exists) {
    await db.createCollection(COLLECTION, {
      validator: {
        $jsonSchema: {
          bsonType: 'object',
          required: ['key', 'value'],
          properties: {
            key: { bsonType: 'string', minLength: 1, maxLength: 120 },
            description: { bsonType: 'string', maxLength: 500 },
            updatedBy: { bsonType: 'string', maxLength: 64 },
          },
        },
      },
      validationLevel: 'strict',
      validationAction: 'error',
    });
  }
  await db.collection(COLLECTION).createIndex({ key: 1 }, { unique: true, name: 'key_1' });

  const now = new Date();
  for (const entry of DEFAULTS) {
    // $setOnInsert never overwrites values an admin has already changed.
    await db
      .collection(COLLECTION)
      .updateOne(
        { key: entry.key },
        { $setOnInsert: { ...entry, createdAt: now, updatedAt: now } },
        { upsert: true },
      );
  }
};

/**
 * Removes only the seeded keys that still hold their default values; keeps admin edits.
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const entry of DEFAULTS) {
    await db.collection(COLLECTION).deleteOne({ key: entry.key, value: entry.value });
  }
  const remaining = await db.collection(COLLECTION).countDocuments();
  if (remaining === 0) {
    await db.collection(COLLECTION).drop();
  }
};
