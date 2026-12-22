import { createApp, SERVICE_NAME } from './app.js';
import { loadEnv } from './config/env.js';
import { connectMongo, disconnectMongo, pingMongo } from './core/db/mongo.js';
import { registerShutdown } from './core/lifecycle/shutdown.js';
import { createLogger } from './core/logger.js';
import { redisRateLimitStore } from './core/middleware/rate-limit.js';
import { closeRedis, createRedis, pingRedis } from './core/redis/redis.js';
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

const redis = createRedis(env.REDIS_URL, logger, { name: SERVICE_NAME });

const app = createApp({
  env,
  logger,
  systemConfig: new SystemConfigService(SystemConfig, logger),
  rateLimitStore: redisRateLimitStore(redis, `${env.REDIS_KEY_PREFIX}:rl:`),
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
    { name: 'redis', run: () => closeRedis(redis) },
    { name: 'mongo', run: disconnectMongo },
  ],
  env.SHUTDOWN_TIMEOUT_MS,
);
