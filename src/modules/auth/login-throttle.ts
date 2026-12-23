import type { Redis } from 'ioredis';
import { errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import { RedisUnavailableError, redisReady } from '../../core/redis/redis.js';

/**
 * Per-account brute-force protection (on top of per-IP rate limits): after `maxFailures`
 * failed logins within the window, the account is locked for the rest of the window.
 */
export interface LoginThrottle {
  /** Seconds until the account may try again, or 0 when not locked. */
  lockedFor(accountKey: string): Promise<number>;
  recordFailure(accountKey: string): Promise<void>;
  reset(accountKey: string): Promise<void>;
}

/**
 * Outage policy: when Redis can't answer, sign-in is refused with 503 (fail closed) instead of
 * allowing unlimited password guessing; recording a failure or clearing the counter never
 * blocks the answer.
 */
export class RedisLoginThrottle implements LoginThrottle {
  private lastLogAt = 0;

  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly logger?: Logger,
    private readonly maxFailures = 5,
    private readonly windowSec = 15 * 60,
  ) {}

  private report(err: unknown, op: string) {
    const now = Date.now();
    if (now - this.lastLogAt < 10_000) return;
    this.lastLogAt = now;
    this.logger?.error({ err, op }, 'login throttle unavailable');
  }

  private key(accountKey: string) {
    return `${this.prefix}:login-failures:${accountKey}`;
  }

  async lockedFor(accountKey: string): Promise<number> {
    let count: string | null;
    let ttl: number;
    try {
      if (!redisReady(this.redis)) throw new RedisUnavailableError();
      [count, ttl] = await Promise.all([
        this.redis.get(this.key(accountKey)),
        this.redis.ttl(this.key(accountKey)),
      ]);
    } catch (err) {
      this.report(err, 'check');
      throw errors.unavailable('Sign-in is temporarily unavailable. Try again in a minute.');
    }
    return Number(count ?? 0) >= this.maxFailures && ttl > 0 ? ttl : 0;
  }

  async recordFailure(accountKey: string): Promise<void> {
    const key = this.key(accountKey);
    try {
      if (!redisReady(this.redis)) throw new RedisUnavailableError();
      const count = await this.redis.incr(key);
      if (count === 1) await this.redis.expire(key, this.windowSec);
    } catch (err) {
      this.report(err, 'record');
    }
  }

  async reset(accountKey: string): Promise<void> {
    if (!redisReady(this.redis)) return;
    await this.redis.del(this.key(accountKey)).catch((err: unknown) => {
      this.report(err, 'reset');
    });
  }
}
