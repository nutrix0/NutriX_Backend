// Phase 10: content CMS. Draft/review/publish revisions of content items, and per-type content
// versions (cache busting). Live content collections (exercises, foods, recipes, achievements)
// gain an optional `cms` sub-document; their validators don't restrict extra fields, so they
// need no change here.
// Index names and options must match the Mongoose models (checked by the integration tests).

const TYPES = { enum: ['exercises', 'foods', 'recipes', 'achievements'] };
const STATUSES = {
  enum: ['draft', 'in_review', 'rejected', 'published', 'superseded', 'withdrawn'],
};

const VALIDATORS = {
  content_revisions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['type', 'key', 'revision', 'status', 'open', 'data', 'authorId', 'version'],
      properties: {
        type: TYPES,
        key: { bsonType: 'string', minLength: 1, maxLength: 80 },
        revision: { bsonType: ['int', 'long', 'double'], minimum: 1 },
        status: STATUSES,
        open: { bsonType: 'bool' },
        data: { bsonType: 'object' },
        authorId: { bsonType: 'string' },
        editors: { bsonType: 'array', items: { bsonType: 'string' } },
        version: { bsonType: ['int', 'long', 'double'], minimum: 1 },
      },
    },
  },
  content_versions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['_id', 'version', 'updatedAt'],
      properties: {
        _id: TYPES,
        version: { bsonType: ['int', 'long', 'double'], minimum: 0 },
        updatedAt: { bsonType: 'date' },
      },
    },
  },
};

const INDEXES = {
  content_revisions: [
    { key: { type: 1, key: 1, revision: 1 }, name: 'type_key_revision', unique: true },
    {
      key: { type: 1, key: 1 },
      name: 'one_open_per_item',
      unique: true,
      partialFilterExpression: { open: true },
    },
    { key: { status: 1, type: 1, submittedAt: 1 }, name: 'status_type_submitted' },
  ],
  content_versions: [],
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
 * Drops the CMS collections, refusing while any revision exists (published revisions are the
 * history of what went live, and drafts are unpublished work).
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  if ((await db.collection('content_revisions').estimatedDocumentCount()) > 0) {
    throw new Error('Refusing to drop non-empty collection content_revisions.');
  }
  for (const name of Object.keys(VALIDATORS)) {
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    if (exists) await db.collection(name).drop();
  }
};
