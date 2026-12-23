// Phase 5: food and recipe library, weekly meal plans, food and water logs.
// Index names and options must match the Mongoose models (checked by the integration tests).

const OBJECT_ID = { bsonType: 'objectId' };
const NUMBER = { bsonType: ['int', 'double', 'long', 'decimal'] };
const LOCAL_DATE = { bsonType: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const ULID = { bsonType: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' };
const SLOT = { enum: ['breakfast', 'mid_morning', 'lunch', 'evening_snack', 'dinner', 'bedtime'] };
const NUTRIENTS = {
  bsonType: 'object',
  required: ['kcal', 'proteinG', 'carbsG', 'fatG', 'fibreG', 'sugarG', 'sodiumMg'],
  properties: {
    kcal: { ...NUMBER, minimum: 0 },
    proteinG: { ...NUMBER, minimum: 0 },
    carbsG: { ...NUMBER, minimum: 0 },
    fatG: { ...NUMBER, minimum: 0 },
    fibreG: { ...NUMBER, minimum: 0 },
    sugarG: { ...NUMBER, minimum: 0 },
    sodiumMg: { ...NUMBER, minimum: 0 },
  },
};
const ITEM = {
  slug: { bsonType: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' },
  name: { bsonType: 'object', required: ['en'] },
  dietType: { enum: ['vegetarian', 'eggetarian', 'non_vegetarian', 'vegan'] },
  per100g: NUTRIENTS,
  servings: { bsonType: 'array', minItems: 1 },
  uncertaintyPct: { ...NUMBER, minimum: 0, maximum: 100 },
  costTier: { enum: [1, 2, 3] },
  status: { enum: ['draft', 'published'] },
};
const ITEM_REQUIRED = [
  'slug',
  'name',
  'dietType',
  'jainFriendly',
  'per100g',
  'servings',
  'uncertaintyPct',
  'status',
];

const VALIDATORS = {
  foods: {
    $jsonSchema: {
      bsonType: 'object',
      required: [...ITEM_REQUIRED, 'category', 'quality'],
      properties: { ...ITEM, quality: { bsonType: 'object', required: ['source', 'grade'] } },
    },
  },
  recipes: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        ...ITEM_REQUIRED,
        'role',
        'mealSlots',
        'ingredients',
        'cookedYieldGrams',
        'yieldServings',
      ],
      properties: {
        ...ITEM,
        role: { enum: ['main', 'staple', 'side', 'snack', 'drink', 'complete'] },
        mealSlots: { bsonType: 'array', minItems: 1, items: SLOT },
        ingredients: { bsonType: 'array', minItems: 1 },
        cookedYieldGrams: { ...NUMBER, minimum: 0, exclusiveMinimum: true },
        yieldServings: { ...NUMBER, minimum: 0, exclusiveMinimum: true },
      },
    },
  },
  meal_plans: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'userId',
        'status',
        'source',
        'weekStart',
        'days',
        'targets',
        'plannerVersion',
        'version',
      ],
      properties: {
        userId: OBJECT_ID,
        status: { enum: ['active', 'archived'] },
        source: { enum: ['template', 'template_adjusted', 'ai', 'ai_adjusted'] },
        weekStart: LOCAL_DATE,
        days: { bsonType: 'array', maxItems: 7 },
      },
    },
  },
  food_log_entries: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'userId',
        'clientId',
        'localDate',
        'slot',
        'kind',
        'quantity',
        'nutrients',
        'uncertaintyPct',
        'source',
        'loggedAt',
        'deleted',
        'clientUpdatedAt',
      ],
      properties: {
        userId: OBJECT_ID,
        clientId: ULID,
        localDate: LOCAL_DATE,
        slot: SLOT,
        kind: { enum: ['food', 'recipe', 'custom'] },
        quantity: { ...NUMBER, minimum: 0, exclusiveMinimum: true },
        nutrients: NUTRIENTS,
        source: { enum: ['plan', 'search', 'quick_add', 'recent'] },
        loggedAt: { bsonType: 'date' },
        deleted: { bsonType: 'bool' },
      },
    },
  },
  water_entries: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'clientId', 'localDate', 'ml', 'loggedAt', 'deleted', 'clientUpdatedAt'],
      properties: {
        userId: OBJECT_ID,
        clientId: ULID,
        localDate: LOCAL_DATE,
        ml: { ...NUMBER, minimum: 1, maximum: 5000 },
        loggedAt: { bsonType: 'date' },
        deleted: { bsonType: 'bool' },
      },
    },
  },
};

const textIndex = (name) => ({
  key: { 'name.en': 'text', 'name.hi': 'text', aliases: 'text' },
  name,
  default_language: 'none',
});

const INDEXES = {
  foods: [
    { key: { slug: 1 }, name: 'slug_unique', unique: true },
    { key: { status: 1, dietType: 1, category: 1 }, name: 'status_diet_category' },
    { key: { allergens: 1 }, name: 'allergens' },
    textIndex('food_text'),
  ],
  recipes: [
    { key: { slug: 1 }, name: 'slug_unique', unique: true },
    { key: { status: 1, dietType: 1, role: 1 }, name: 'status_diet_role' },
    { key: { mealSlots: 1 }, name: 'meal_slots' },
    { key: { allergens: 1 }, name: 'allergens' },
    textIndex('recipe_text'),
  ],
  meal_plans: [
    { key: { userId: 1, status: 1, weekStart: -1 }, name: 'user_status_week' },
    {
      key: { userId: 1 },
      name: 'one_active_per_user',
      unique: true,
      partialFilterExpression: { status: 'active' },
    },
  ],
  food_log_entries: [
    { key: { userId: 1, clientId: 1 }, name: 'user_client_id', unique: true },
    { key: { userId: 1, localDate: -1 }, name: 'user_local_date' },
    { key: { userId: 1, itemId: 1, loggedAt: -1 }, name: 'user_item_recent' },
  ],
  water_entries: [
    { key: { userId: 1, clientId: 1 }, name: 'user_client_id', unique: true },
    { key: { userId: 1, localDate: -1 }, name: 'user_local_date' },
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
 * Drops the new collections, refusing if any holds user data (food content can be re-imported).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  for (const name of ['meal_plans', 'food_log_entries', 'water_entries']) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new Error(`Refusing to drop non-empty collection ${name}; export or delete it first.`);
    }
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
