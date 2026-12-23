import { RedisAiCounterStore } from './ai/counters.js';
import { AI_GENERATE_JOB_NAME, BullMqAiJobQueue } from './ai/generation/job-queue.js';
import { loadEnv } from './config/env.js';
import { buildServices } from './container.js';
import { connectMongo, disconnectMongo } from './core/db/mongo.js';
import { registerShutdown } from './core/lifecycle/shutdown.js';
import { createLogger } from './core/logger.js';
import { createQueue, createWorker, QueueName, queuePrefix } from './core/queue/queues.js';
import { closeRedis, createRedis } from './core/redis/redis.js';
import { RedisLoginThrottle } from './modules/auth/login-throttle.js';
import { RedisRevocationList } from './modules/auth/revocation.js';
import { EMAIL_JOB_NAME, QueueEmailOutbox } from './modules/email/email.outbox.js';
import { SmtpEmailSender } from './modules/email/email.sender.js';
import type { EmailMessage } from './modules/email/email.templates.js';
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

// AI plan generation runs the same application services as the API.
const commands = createRedis(env.REDIS_URL, logger, { name: `${SERVICE_NAME}-commands` });
const emailQueue = createQueue(QueueName.email, connection, prefix);
const aiQueue = createQueue(QueueName.ai, connection, prefix);
const services = buildServices(env, logger, {
  revocations: new RedisRevocationList(commands, env.REDIS_KEY_PREFIX),
  throttle: new RedisLoginThrottle(commands, env.REDIS_KEY_PREFIX),
  outbox: new QueueEmailOutbox(emailQueue),
  aiCounters: new RedisAiCounterStore(commands),
  aiJobs: new BullMqAiJobQueue(aiQueue),
});
const aiWorker = createWorker(
  QueueName.ai,
  async (job) => {
    if (job.name !== AI_GENERATE_JOB_NAME)
      throw new Error(`unknown job "${job.name}" on queue ${QueueName.ai}`);
    const { jobId } = job.data as { jobId: string };
    await services.planGeneration.run(jobId);
  },
  connection,
  prefix,
  // Each job makes at most three model calls; keep provider concurrency modest.
  { concurrency: 3, lockDuration: 5 * 60_000 },
);
logger.info(
  { ai: services.ai.configured ? 'enabled' : 'disabled (no ANTHROPIC_API_KEY)' },
  'ai provider',
);

const emailSender = new SmtpEmailSender(env.SMTP_URL, env.EMAIL_FROM);
const emailWorker = createWorker(
  QueueName.email,
  async (job) => {
    if (job.name !== EMAIL_JOB_NAME)
      throw new Error(`unknown job "${job.name}" on queue ${QueueName.email}`);
    const message = job.data as EmailMessage;
    await emailSender.send(message);
    // Never log the recipient or the code.
    logger.info({ jobId: job.id, template: message.template }, 'email sent');
  },
  connection,
  prefix,
  { concurrency: 5 },
);

for (const worker of [systemWorker, emailWorker, aiWorker]) {
  worker.on('failed', (job, err) => {
    logger.error({ err, jobId: job?.id, jobName: job?.name, queue: worker.name }, 'job failed');
  });
  worker.on('error', (err) => {
    logger.error({ err, queue: worker.name }, 'worker error');
  });
}

// Write one heartbeat immediately so /readyz reports the worker without waiting 30s.
await writeHeartbeat(connection, env.REDIS_KEY_PREFIX);
logger.info({ queues: [QueueName.system, QueueName.email, QueueName.ai] }, 'worker started');

registerShutdown(
  logger,
  [
    {
      name: 'workers',
      run: () =>
        Promise.all([systemWorker.close(), emailWorker.close(), aiWorker.close()]).then(
          () => undefined,
        ),
    },
    { name: 'smtp', run: () => (emailSender.close(), Promise.resolve()) },
    {
      name: 'queues',
      run: () =>
        Promise.all([systemQueue.close(), emailQueue.close(), aiQueue.close()]).then(
          () => undefined,
        ),
    },
    {
      name: 'redis',
      run: () => Promise.all([closeRedis(connection), closeRedis(commands)]).then(() => undefined),
    },
    { name: 'mongo', run: disconnectMongo },
  ],
  env.SHUTDOWN_TIMEOUT_MS,
);
