import { Redis } from 'ioredis';
import type { Logger } from '../logger.js';

export interface RedisClientOptions {
  /** Shown in `CLIENT LIST` on the server; helps when debugging connections. */
  name: string;
  /**
   * BullMQ workers need `maxRetriesPerRequest: null` (block until Redis is back) instead of
   * failing commands after a few retries.
   */
  forQueue?: boolean;
  /** Fail a command that gets no reply in time (including while disconnected). Not for queues. */
  commandTimeoutMs?: number;
}

export function createRedis(url: string, logger: Logger, options: RedisClientOptions): Redis {
  const client = new Redis(url, {
    connectionName: options.name,
    maxRetriesPerRequest: options.forQueue ? null : 3,
    enableReadyCheck: true,
    ...(options.commandTimeoutMs && !options.forQueue
      ? { commandTimeout: options.commandTimeoutMs }
      : {}),
    // Exponential backoff capped at 5s.
    retryStrategy: (times) => Math.min(2 ** times * 50, 5_000),
  });
  let lastErrorLogAt = 0;
  client.on('error', (err: Error) => {
    // Avoid flooding logs during an outage: at most one line every 10s per client.
    const now = Date.now();
    if (now - lastErrorLogAt > 10_000) {
      lastErrorLogAt = now;
      logger.error(
        { err: { name: err.name, message: err.message }, client: options.name },
        'redis error',
      );
    }
  });
  client.on('ready', () => {
    logger.info({ client: options.name }, 'redis ready');
  });
  return client;
}

/**
 * Whether the client is connected right now. Request-path callers check it to fail at once
 * during an outage instead of waiting out the command timeout on every call.
 */
export function redisReady(client: Pick<Redis, 'status'>): boolean {
  return client.status === 'ready';
}

/** Thrown instead of sending a command while Redis is disconnected. */
export class RedisUnavailableError extends Error {
  constructor() {
    super('redis is not connected');
    this.name = 'RedisUnavailableError';
  }
}

/** Runs `fn` only when connected; rejects at once otherwise. */
export function whenRedisReady<T>(client: Pick<Redis, 'status'>, fn: () => Promise<T>): Promise<T> {
  return redisReady(client) ? fn() : Promise.reject(new RedisUnavailableError());
}

export async function pingRedis(client: Redis): Promise<void> {
  await client.ping();
}

/** Closes gracefully, falling back to a hard disconnect if the connection is unhealthy. */
export async function closeRedis(client: Redis): Promise<void> {
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}
