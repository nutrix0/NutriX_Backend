import type { Redis } from 'ioredis';

/**
 * Remembers revoked sessions for as long as their access tokens could still be valid, so logout,
 * password change and theft detection take effect immediately rather than after expiry.
 */
export interface RevocationList {
  revoke(sessionIds: string[], ttlSec: number): Promise<void>;
  isRevoked(sessionId: string): Promise<boolean>;
}

export class RedisRevocationList implements RevocationList {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
  ) {}

  private key(sessionId: string) {
    return `${this.prefix}:revoked-session:${sessionId}`;
  }

  async revoke(sessionIds: string[], ttlSec: number): Promise<void> {
    if (sessionIds.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const id of sessionIds) pipeline.set(this.key(id), '1', 'EX', ttlSec);
    await pipeline.exec();
  }

  async isRevoked(sessionId: string): Promise<boolean> {
    return (await this.redis.exists(this.key(sessionId))) === 1;
  }
}
