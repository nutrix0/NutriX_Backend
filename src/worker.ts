import { loadEnv } from './config/env.js';
import { connectMongo, disconnectMongo } from './core/db/mongo.js';
import { registerShutdown } from './core/lifecycle/shutdown.js';
import { createLogger } from './core/logger.js';
import { createQueue, createWorker, QueueName, queuePrefix } from './core/queue/queues.js';
import { closeRedis, createRedis } from './core/redis/redis.js';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_JOB_NAME,
  HEARTBEAT_SCHEDULER_ID,
  writeHeartbeat,
} from './modules/system/worker-heartbeat.js';

const SERVICE_NAME = 'nutrix-worker';

const env = loadEnv();
const logger = createLogger(env, SERVICE_NAME);

try {
  // Job processors in later phases read and write application data.
  await connectMongo(env, logger, SERVICE_NAME);
} catch (err) {
  logger.fatal({ err }, 'could not connect to mongodb; exiting');
  process.exit(1);
}

const connection = createRedis(env.REDIS_URL, logger, { name: SERVICE_NAME, forQueue: true });
const prefix = queuePrefix(env.REDIS_KEY_PREFIX);

const systemQueue = createQueue(QueueName.system, connection, prefix);
await systemQueue.upsertJobScheduler(
  HEARTBEAT_SCHEDULER_ID,
  { every: HEARTBEAT_INTERVAL_MS },
  { name: HEARTBEAT_JOB_NAME, opts: { attempts: 1, removeOnComplete: true, removeOnFail: 100 } },
);

const systemWorker = createWorker(
  QueueName.system,
  async (job) => {
    switch (job.name) {
      case HEARTBEAT_JOB_NAME:
        return writeHeartbeat(connection, env.REDIS_KEY_PREFIX);
      default:
        throw new Error(`unknown job "${job.name}" on queue ${QueueName.system}`);
    }
  },
  connection,
  prefix,
  { concurrency: 1 },
);

systemWorker.on('failed', (job, err) => {
  logger.error({ err, jobId: job?.id, jobName: job?.name }, 'job failed');
});
systemWorker.on('error', (err) => {
  logger.error({ err }, 'worker error');
});

// Write one heartbeat immediately so /readyz reports the worker without waiting 30s.
await writeHeartbeat(connection, env.REDIS_KEY_PREFIX);
logger.info({ queues: [QueueName.system] }, 'worker started');

registerShutdown(
  logger,
  [
    { name: 'workers', run: () => systemWorker.close() },
    { name: 'queues', run: () => systemQueue.close() },
    { name: 'redis', run: () => closeRedis(connection) },
    { name: 'mongo', run: disconnectMongo },
  ],
  env.SHUTDOWN_TIMEOUT_MS,
);
