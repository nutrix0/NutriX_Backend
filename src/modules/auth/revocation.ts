import type { Redis } from 'ioredis';
import type { Logger } from '../../core/logger.js';
import { whenRedisReady } from '../../core/redis/redis.js';

/**
 * Remembers revoked sessions for as long as their access tokens could still be valid, so logout,
 * password change and theft detection take effect immediately rather than after expiry.
 */
export interface RevocationList {
  revoke(sessionIds: string[], ttlSec: number): Promise<void>;
  isRevoked(sessionId: string): Promise<boolean>;
}

/**
 * Outage policy: if Redis can't answer, `isRevoked` says "not revoked" (logged) rather than
 * locking every signed-in user out. Exposure is bounded by the access-token lifetime (15 min):
 * refresh tokens are checked in MongoDB, so a revoked session can't be extended.
 */
export class RedisRevocationList implements RevocationList {
  private lastLogAt = 0;

  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly logger?: Logger,
  ) {}

  private report(err: unknown, op: string) {
    const now = Date.now();
    if (now - this.lastLogAt < 10_000) return;
    this.lastLogAt = now;
    this.logger?.error({ err, op }, 'revocation list unavailable');
  }

  private key(sessionId: string) {
    return `${this.prefix}:revoked-session:${sessionId}`;
  }

  async revoke(sessionIds: string[], ttlSec: number): Promise<void> {
    if (sessionIds.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const id of sessionIds) pipeline.set(this.key(id), '1', 'EX', ttlSec);
    // The sessions are already ended in MongoDB; only the early cut-off of access tokens is lost.
    await whenRedisReady(this.redis, () => pipeline.exec()).catch((err: unknown) => {
      this.report(err, 'revoke');
    });
  }

  async isRevoked(sessionId: string): Promise<boolean> {
    try {
      return (await whenRedisReady(this.redis, () => this.redis.exists(this.key(sessionId)))) === 1;
    } catch (err) {
      this.report(err, 'check');
      return false;
    }
  }
}
