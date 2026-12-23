/** Builds the application services for one-off admin scripts (same wiring as the worker). */
import { RedisAiCounterStore } from '../src/ai/counters.js';
import { loadEnv } from '../src/config/env.js';
import { buildServices } from '../src/container.js';
import { connectMongo, disconnectMongo } from '../src/core/db/mongo.js';
import { createLogger } from '../src/core/logger.js';
import { createQueue, QueueName, queuePrefix } from '../src/core/queue/queues.js';
import { closeRedis, createRedis } from '../src/core/redis/redis.js';
import { RedisLoginThrottle } from '../src/modules/auth/login-throttle.js';
import { RedisRevocationList } from '../src/modules/auth/revocation.js';
import { RedisEntitlementCache } from '../src/modules/billing/entitlement.service.js';
import { QueueEmailOutbox } from '../src/modules/email/email.outbox.js';

export async function withServices<T>(
  name: string,
  run: (services: ReturnType<typeof buildServices>) => Promise<T>,
): Promise<T> {
  const env = loadEnv();
  const logger = createLogger(env, name);
  await connectMongo(env, logger, name);
  const redis = createRedis(env.REDIS_URL, logger, { name });
  const queueConnection = createRedis(env.REDIS_URL, logger, {
    name: `${name}-queue`,
    forQueue: true,
  });
  const emailQueue = createQueue(
    QueueName.email,
    queueConnection,
    queuePrefix(env.REDIS_KEY_PREFIX),
  );
  try {
    const services = buildServices(env, logger, {
      revocations: new RedisRevocationList(redis, env.REDIS_KEY_PREFIX),
      throttle: new RedisLoginThrottle(redis, env.REDIS_KEY_PREFIX),
      outbox: new QueueEmailOutbox(emailQueue),
      aiCounters: new RedisAiCounterStore(redis),
      entitlementCache: new RedisEntitlementCache(redis),
    });
    return await run(services);
  } finally {
    await emailQueue.close();
    await closeRedis(queueConnection);
    await closeRedis(redis);
    await disconnectMongo();
  }
}
