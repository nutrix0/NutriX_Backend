import { RedisAiCounterStore } from './ai/counters.js';
import { BullMqAiJobQueue } from './ai/generation/job-queue.js';
import { BullMqCampaignQueue } from './modules/admin/admin-jobs.js';
import { createApp, SERVICE_NAME } from './app.js';
import { buildServices } from './container.js';
import { loadEnv } from './config/env.js';
import { connectMongo, disconnectMongo, pingMongo } from './core/db/mongo.js';
import { registerShutdown } from './core/lifecycle/shutdown.js';
import { createLogger } from './core/logger.js';
import { redisRateLimitStore } from './core/middleware/rate-limit.js';
import { createQueue, QueueName, queuePrefix } from './core/queue/queues.js';
import { closeRedis, createRedis, pingRedis } from './core/redis/redis.js';
import { RedisLoginThrottle } from './modules/auth/login-throttle.js';
import { RedisEntitlementCache } from './modules/billing/entitlement.service.js';
import { RedisRevocationList } from './modules/auth/revocation.js';
import { QueueEmailOutbox } from './modules/email/email.outbox.js';
import { SystemConfig } from './modules/system/system-config.model.js';
import { SystemConfigService } from './modules/system/system-config.service.js';
import { readHeartbeat } from './modules/system/worker-heartbeat.js';

const env = loadEnv();
const logger = createLogger(env, SERVICE_NAME);

try {
  await connectMongo(env, logger, SERVICE_NAME);
} catch (err) {
  logger.fatal({ err }, 'could not connect to mongodb; exiting');
  process.exit(1);
}

// Request-path commands give up after REDIS_COMMAND_TIMEOUT_MS so a Redis outage degrades
// (see docs/resilience.md) instead of holding requests through reconnect backoff.
const redis = createRedis(env.REDIS_URL, logger, {
  name: SERVICE_NAME,
  commandTimeoutMs: env.REDIS_COMMAND_TIMEOUT_MS,
});
// BullMQ needs its own connection that never gives up retrying.
const queueConnection = createRedis(env.REDIS_URL, logger, {
  name: `${SERVICE_NAME}-queue`,
  forQueue: true,
});
const emailQueue = createQueue(QueueName.email, queueConnection, queuePrefix(env.REDIS_KEY_PREFIX));
const aiQueue = createQueue(QueueName.ai, queueConnection, queuePrefix(env.REDIS_KEY_PREFIX));
const adminQueue = createQueue(QueueName.admin, queueConnection, queuePrefix(env.REDIS_KEY_PREFIX));

const services = buildServices(env, logger, {
  revocations: new RedisRevocationList(redis, env.REDIS_KEY_PREFIX, logger),
  throttle: new RedisLoginThrottle(redis, env.REDIS_KEY_PREFIX, logger),
  outbox: new QueueEmailOutbox(emailQueue),
  aiCounters: new RedisAiCounterStore(redis),
  aiJobs: new BullMqAiJobQueue(aiQueue),
  entitlementCache: new RedisEntitlementCache(redis),
  campaignJobs: new BullMqCampaignQueue(adminQueue),
});
logger.info(
  { ai: services.ai.configured ? 'enabled' : 'disabled (no ANTHROPIC_API_KEY)' },
  'ai provider',
);
logger.info(
  {
    razorpay: services.billing.razorpayConfigured ? 'configured' : 'off',
    play: services.billing.playConfigured ? 'configured' : 'off',
  },
  'billing',
);

const app = createApp({
  env,
  logger,
  systemConfig: new SystemConfigService(SystemConfig, logger),
  services,
  rateLimitStore: (name) =>
    redisRateLimitStore(redis, `${env.REDIS_KEY_PREFIX}:rl:${name}:`, name, logger),
  readinessChecks: [
    { name: 'mongo', required: true, check: async () => (await pingMongo(), undefined) },
    { name: 'redis', required: true, check: async () => (await pingRedis(redis), undefined) },
    {
      name: 'worker',
      required: false,
      check: async () => {
        const beat = await readHeartbeat(redis, env.REDIS_KEY_PREFIX);
        if (!beat) throw new Error('no worker heartbeat in the last 90s');
        return { lastSeenAt: beat.at };
      },
    },
  ],
});

const server = app.listen(env.PORT, env.HOST, (err?: Error) => {
  if (err) {
    logger.fatal({ err }, 'http server failed to start');
    process.exit(1);
  }
  logger.info({ port: env.PORT, host: env.HOST }, 'http server listening');
});
// Longer than typical load balancer idle timeouts (60s) to avoid 502s on reused connections.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

registerShutdown(
  logger,
  [
    {
      name: 'http',
      run: () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
          server.closeIdleConnections();
        }),
    },
    {
      name: 'queues',
      run: () =>
        Promise.all([emailQueue.close(), aiQueue.close(), adminQueue.close()]).then(
          () => undefined,
        ),
    },
    {
      name: 'redis',
      run: () =>
        Promise.all([closeRedis(redis), closeRedis(queueConnection)]).then(() => undefined),
    },
    { name: 'mongo', run: disconnectMongo },
  ],
  env.SHUTDOWN_TIMEOUT_MS,
);
