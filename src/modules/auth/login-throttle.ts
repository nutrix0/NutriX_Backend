import type { Redis } from 'ioredis';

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

export class RedisLoginThrottle implements LoginThrottle {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly maxFailures = 5,
    private readonly windowSec = 15 * 60,
  ) {}

  private key(accountKey: string) {
    return `${this.prefix}:login-failures:${accountKey}`;
  }

  async lockedFor(accountKey: string): Promise<number> {
    const [count, ttl] = await Promise.all([
      this.redis.get(this.key(accountKey)),
      this.redis.ttl(this.key(accountKey)),
    ]);
    return Number(count ?? 0) >= this.maxFailures && ttl > 0 ? ttl : 0;
  }

  async recordFailure(accountKey: string): Promise<void> {
    const key = this.key(accountKey);
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, this.windowSec);
  }

  async reset(accountKey: string): Promise<void> {
    await this.redis.del(this.key(accountKey));
  }
}
