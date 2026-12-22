import mongoose from 'mongoose';
import type { Env } from '../../config/env.js';
import type { Logger } from '../logger.js';

export type MongoEnv = Pick<
  Env,
  'MONGODB_URI' | 'MONGODB_DB_NAME' | 'MONGODB_MAX_POOL_SIZE' | 'NODE_ENV'
>;

let listenersAttached = false;

function configureMongoose(env: MongoEnv): void {
  // Drop filter keys that aren't in the schema instead of passing them to MongoDB.
  mongoose.set('strictQuery', true);
  // Indexes are created by migrations in production, never implicitly at boot.
  mongoose.set('autoIndex', env.NODE_ENV !== 'production');
  mongoose.set('autoCreate', env.NODE_ENV !== 'production');
}

function attachListeners(logger: Logger): void {
  if (listenersAttached) return;
  listenersAttached = true;
  const conn = mongoose.connection;
  conn.on('disconnected', () => {
    logger.warn('mongodb disconnected');
  });
  conn.on('reconnected', () => {
    logger.info('mongodb reconnected');
  });
  conn.on('error', (err: Error) => {
    logger.error({ err: { name: err.name, message: err.message } }, 'mongodb connection error');
  });
}

/** Connects the default Mongoose connection. Throws if the cluster can't be reached. */
export async function connectMongo(env: MongoEnv, logger: Logger, appName: string) {
  configureMongoose(env);
  attachListeners(logger);
  await mongoose.connect(env.MONGODB_URI, {
    dbName: env.MONGODB_DB_NAME,
    maxPoolSize: env.MONGODB_MAX_POOL_SIZE,
    serverSelectionTimeoutMS: 10_000,
    appName,
  });
  logger.info({ db: env.MONGODB_DB_NAME }, 'mongodb connected');
  return mongoose.connection;
}

export async function pingMongo(): Promise<void> {
  const db = mongoose.connection.db;
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected || !db) {
    throw new Error('mongodb not connected');
  }
  await db.admin().ping();
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}
