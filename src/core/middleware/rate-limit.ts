import type { Redis } from 'ioredis';
import { rateLimit, type Options, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { AppError, ErrorCode } from '../http/errors.js';

export interface RateLimiterOptions {
  /** Max requests per window per key (client IP by default). */
  limit: number;
  windowMs: number;
  /** Shared store; omit only in tests (in-memory store is per-process). */
  store?: Store;
  keyGenerator?: Options['keyGenerator'];
}

/** A Redis-backed store, so limits hold across API replicas. */
export function redisRateLimitStore(redis: Redis, prefix: string): Store {
  return new RedisStore({
    prefix,
    sendCommand: (command: string, ...args: string[]) =>
      redis.call(command, ...args) as Promise<RedisReply>,
  });
}

export function createRateLimiter(options: RateLimiterOptions) {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: 'draft-6',
    legacyHeaders: false,
    ...(options.store ? { store: options.store } : {}),
    ...(options.keyGenerator ? { keyGenerator: options.keyGenerator } : {}),
    handler: (req, _res, next, opts) => {
      const resetTime = (req as { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const msUntilReset = resetTime ? resetTime.getTime() - Date.now() : opts.windowMs;
      const retryAfterSec = Math.max(1, Math.ceil(msUntilReset / 1000));
      next(
        new AppError(429, ErrorCode.RATE_LIMITED, {
          detail: 'Rate limit exceeded. Retry later.',
          headers: { 'Retry-After': String(retryAfterSec) },
        }),
      );
    },
  });
}
