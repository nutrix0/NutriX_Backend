import type { Redis } from 'ioredis';

/** Counters that expire at a fixed time (quota windows, the daily spend). */
export interface AiCounterStore {
  /** Adds `by` to every key (setting its expiry) and returns the new values, in order. */
  add(keys: readonly { key: string; expireAt: Date }[], by: number): Promise<number[]>;
  get(keys: readonly string[]): Promise<number[]>;
}

export class RedisAiCounterStore implements AiCounterStore {
  constructor(private readonly redis: Redis) {}

  async add(keys: readonly { key: string; expireAt: Date }[], by: number): Promise<number[]> {
    if (!keys.length) return [];
    const tx = this.redis.multi();
    for (const k of keys) {
      tx.incrby(k.key, by);
      tx.pexpireat(k.key, k.expireAt.getTime());
    }
    const results = (await tx.exec()) ?? [];
    return keys.map((_, i) => {
      const [err, value] = results[i * 2] ?? [null, 0];
      if (err) throw err;
      return Number(value);
    });
  }

  async get(keys: readonly string[]): Promise<number[]> {
    if (!keys.length) return [];
    const values = await this.redis.mget(...keys);
    return values.map((v) => Number(v ?? 0));
  }
}
