import type { Redis } from 'ioredis';
import { rateLimit, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { AppError, ErrorCode, errors } from '../http/errors.js';
import type { Logger } from '../logger.js';
import { whenRedisReady } from '../redis/redis.js';

export interface RateLimiterOptions {
  /** Max requests per window per key (client IP by default). */
  limit: number;
  windowMs: number;
  /** Shared store; omit only in tests (in-memory store is per-process). */
  store?: Store;
  keyGenerator?: Options['keyGenerator'];
}

/**
 * Limiters that protect credentials or send email. If their counters are unavailable (Redis
 * down) they refuse with 503 rather than let guessing or mail floods through unlimited. Every
 * other limiter lets requests through, so a Redis outage doesn't take the whole API down;
 * Cloudflare's rate limiting stays in front of both.
 */
export const FAIL_CLOSED_LIMITERS: ReadonlySet<string> = new Set([
  'auth-login',
  'auth-register',
  'auth-codes',
  'admin-login',
  'admin-mfa',
  'public-deletion-requests',
  'public-deletion-confirm',
]);

/** Wraps a store so its failures are logged (at most every 10 s) and handled per the policy. */
export class FailSafeStore implements Store {
  private lastLogAt = 0;
  readonly localKeys = false;

  constructor(
    private readonly inner: Store,
    private readonly opts: { name: string; failClosed: boolean; logger?: Logger },
  ) {}

  get prefix() {
    return this.inner.prefix;
  }

  init(options: Options) {
    return this.inner.init?.(options);
  }

  private report(err: unknown) {
    const now = Date.now();
    if (now - this.lastLogAt < 10_000) return;
    this.lastLogAt = now;
    this.opts.logger?.error(
      { err, limiter: this.opts.name, policy: this.opts.failClosed ? 'closed' : 'open' },
      'rate limit store unavailable',
    );
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    try {
      return await this.inner.get?.(key);
    } catch (err) {
      this.report(err);
      return undefined;
    }
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    try {
      return await this.inner.increment(key);
    } catch (err) {
      this.report(err);
      if (this.opts.failClosed) {
        throw errors.unavailable('This is temporarily unavailable. Try again in a minute.');
      }
      return { totalHits: 1, resetTime: undefined };
    }
  }

  async decrement(key: string): Promise<void> {
    await Promise.resolve(this.inner.decrement(key)).catch((err: unknown) => {
      this.report(err);
    });
  }

  async resetKey(key: string): Promise<void> {
    await Promise.resolve(this.inner.resetKey(key)).catch((err: unknown) => {
      this.report(err);
    });
  }
}

/** A Redis-backed store, so limits hold across API replicas. */
export function redisRateLimitStore(
  redis: Redis,
  prefix: string,
  name = 'global',
  logger?: Logger,
): Store {
  const inner = new RedisStore({
    prefix,
    sendCommand: (command: string, ...args: string[]) =>
      whenRedisReady(redis, () => redis.call(command, ...args) as Promise<RedisReply>),
  });
  return new FailSafeStore(inner, {
    name,
    failClosed: FAIL_CLOSED_LIMITERS.has(name),
    ...(logger ? { logger } : {}),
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
