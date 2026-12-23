// Phase 3: targets history, and safety-assessment fields on health_profiles.
// Index names and options must match the Mongoose models (checked by the integration tests).

const TARGETS_VALIDATOR = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['userId', 'effectiveFrom', 'reason', 'engineVersion', 'inputsHash', 'result'],
    properties: {
      userId: { bsonType: 'objectId' },
      effectiveFrom: { bsonType: 'date' },
      engineVersion: { bsonType: 'string' },
      inputsHash: { bsonType: 'string', pattern: '^[0-9a-f]{64}$' },
      result: { bsonType: 'object' },
      healthInfluenced: { bsonType: 'bool' },
    },
  },
};

/** Phase 2 rules plus: the assessment must also be encrypted, and no plaintext tags. */
const HEALTH_VALIDATOR_V2 = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['userId', 'answersEnc'],
    properties: {
      answersEnc: { bsonType: 'string', pattern: '^v1\\.' },
      answers: { not: {} },
      assessmentEnc: { bsonType: 'string', pattern: '^v1\\.' },
      constraintTags: { not: {} },
      riskLevel: { enum: ['unassessed', 'low', 'moderate', 'high'] },
    },
  },
};

const HEALTH_VALIDATOR_V1 = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['userId', 'answersEnc'],
    properties: {
      answersEnc: { bsonType: 'string', pattern: '^v1\\.' },
      answers: { not: {} },
    },
  },
};

/**
 * @param {import('mongodb').Db} db
 */
export const up = async (db) => {
  const exists = await db.listCollections({ name: 'targets' }, { nameOnly: true }).hasNext();
  if (exists) {
    await db.command({
      collMod: 'targets',
      validator: TARGETS_VALIDATOR,
      validationLevel: 'strict',
    });
  } else {
    await db.createCollection('targets', {
      validator: TARGETS_VALIDATOR,
      validationLevel: 'strict',
    });
  }
  await db
    .collection('targets')
    .createIndex({ userId: 1, effectiveFrom: -1, _id: -1 }, { name: 'user_effective_from' });

  // Phase 2 never wrote 'blocked'; fold any such value into 'unassessed' so it's re-assessed.
  await db
    .collection('health_profiles')
    .updateMany({ riskLevel: 'blocked' }, { $set: { riskLevel: 'unassessed' } });
  await db.command({
    collMod: 'health_profiles',
    validator: HEALTH_VALIDATOR_V2,
    validationLevel: 'strict',
  });
  await db.collection('health_profiles').createIndex({ riskLevel: 1 }, { name: 'risk_level_1' });
};

/**
 * Restores the Phase 2 validator and drops `targets` only while it's empty.
 * @param {import('mongodb').Db} db
 */
export const down = async (db) => {
  const exists = await db.listCollections({ name: 'targets' }, { nameOnly: true }).hasNext();
  if (exists) {
    const count = await db.collection('targets').estimatedDocumentCount();
    if (count > 0) throw new Error(`refusing to drop "targets": it contains ${count} documents`);
    await db.collection('targets').drop();
  }
  await db
    .collection('health_profiles')
    .dropIndex('risk_level_1')
    .catch(() => undefined);
  await db.command({
    collMod: 'health_profiles',
    validator: HEALTH_VALIDATOR_V1,
    validationLevel: 'strict',
  });
};
