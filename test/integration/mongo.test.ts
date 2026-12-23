import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Db } from 'mongodb';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectMongo, disconnectMongo, pingMongo } from '../../src/core/db/mongo.js';
import { SystemConfig } from '../../src/modules/system/system-config.model.js';
import {
  APP_CONFIG_DEFAULTS,
  APP_CONFIG_KEYS,
  SystemConfigService,
} from '../../src/modules/system/system-config.service.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';

interface Migration {
  up: (db: Db) => Promise<void>;
  down: (db: Db) => Promise<void>;
}

const migrationPath = path.resolve('migrations/20261222000000-system-config-baseline.js');
const loadBaseline = async () => (await import(migrationPath)) as Migration;

let mongod: MongoMemoryServer;
let db: Db;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await connectMongo(
    {
      MONGODB_URI: mongod.getUri(),
      MONGODB_DB_NAME: 'nutrix_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
});

afterAll(async () => {
  await disconnectMongo();
  await mongod.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
});

describe('mongo connection', () => {
  it('pings', async () => {
    await expect(pingMongo()).resolves.toBeUndefined();
  });
});

describe('migration 20261222000000-system-config-baseline', () => {
  it('creates the collection, unique index and defaults matching the service', async () => {
    const { up } = await loadBaseline();
    await up(db);

    const indexes = await db.collection('system_config').indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'key_1', unique: true })]),
    );

    const docs = await db.collection('system_config').find().toArray();
    const byKey = Object.fromEntries(docs.map((d) => [d.key as string, d.value as unknown]));
    expect(byKey).toEqual({
      [APP_CONFIG_KEYS.androidMinVersion.key]: APP_CONFIG_DEFAULTS.android.minVersion,
      [APP_CONFIG_KEYS.androidLatestVersion.key]: APP_CONFIG_DEFAULTS.android.latestVersion,
      [APP_CONFIG_KEYS.maintenance.key]: APP_CONFIG_DEFAULTS.maintenance,
    });
  });

  it('is idempotent and never overwrites admin edits', async () => {
    const { up } = await loadBaseline();
    await up(db);
    await db
      .collection('system_config')
      .updateOne({ key: 'app.android.minVersion' }, { $set: { value: '2.0.0' } });
    await up(db);
    expect(await db.collection('system_config').countDocuments()).toBe(3);
    const doc = await db.collection('system_config').findOne({ key: 'app.android.minVersion' });
    expect(doc?.value).toBe('2.0.0');
  });

  it('down keeps edited values and drops the collection once empty', async () => {
    const { up, down } = await loadBaseline();
    await up(db);
    await db
      .collection('system_config')
      .updateOne({ key: 'app.android.minVersion' }, { $set: { value: '2.0.0' } });
    await down(db);
    expect(await db.collection('system_config').countDocuments()).toBe(1);

    await db.collection('system_config').deleteMany({});
    await up(db);
    await down(db);
    const names = (await db.listCollections().toArray()).map((c) => c.name);
    expect(names).not.toContain('system_config');
  });

  it('enforces the validator: key is required', async () => {
    const { up } = await loadBaseline();
    await up(db);
    await expect(db.collection('system_config').insertOne({ value: 1 })).rejects.toThrow(
      /validation/i,
    );
  });
});

describe('GET /v1/config/app against MongoDB', () => {
  it('reads seeded and edited values through the real model', async () => {
    const { up } = await loadBaseline();
    await up(db);
    await SystemConfig.updateOne(
      { key: 'app.maintenance' },
      { $set: { value: { enabled: true, message: { en: 'Upgrading', hi: 'अपग्रेड हो रहा है' } } } },
    );
    const app = buildTestApp({ systemConfig: new SystemConfigService(SystemConfig, silentLogger) });
    const res = await request(app).get('/v1/config/app').set('Accept-Language', 'hi').expect(200);
    expect(res.body).toEqual({
      android: { minVersion: '1.0.0', latestVersion: '1.0.0' },
      maintenance: { enabled: true, message: 'अपग्रेड हो रहा है' },
      features: {},
    });
  });
});
