import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { decrypt, encrypt, type KeyWrapper } from '../../core/crypto/envelope.js';
import type { UserKeyDoc, UserKeyModel } from './user-key.model.js';

const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 1_000;

/**
 * Encrypts sensitive fields with a per-user data key (envelope encryption). Unwrapped keys are
 * cached in memory briefly so a request doesn't need a key-unwrap per field.
 */
export class FieldCipher {
  private readonly cache = new Map<string, { key: Buffer; expiresAt: number }>();

  constructor(
    private readonly model: UserKeyModel,
    private readonly wrapper: KeyWrapper,
  ) {}

  async encryptJson(userId: string, field: string, value: unknown): Promise<string> {
    const key = await this.dataKey(userId, true);
    return encrypt(key, Buffer.from(JSON.stringify(value), 'utf8'), `${userId}:${field}`);
  }

  async decryptJson<T>(userId: string, field: string, payload: string): Promise<T> {
    const key = await this.dataKey(userId, false);
    return JSON.parse(decrypt(key, payload, `${userId}:${field}`).toString('utf8')) as T;
  }

  /** Crypto-shredding: after this, the user's encrypted data can never be decrypted. */
  async destroyKey(userId: string): Promise<void> {
    this.cache.delete(userId);
    await this.model.deleteOne({ userId: new Types.ObjectId(userId) });
  }

  private async dataKey(userId: string, createIfMissing: boolean): Promise<Buffer> {
    const cached = this.cache.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.key;

    let doc = await this.model.findOne({ userId: new Types.ObjectId(userId) }).lean<UserKeyDoc>();
    if (!doc) {
      if (!createIfMissing) throw new Error('no data key for user');
      const key = randomBytes(32);
      try {
        await this.model.create({
          userId: new Types.ObjectId(userId),
          wrappedKey: await this.wrapper.wrap(key, userId),
          masterKeyId: this.wrapper.keyId,
        });
      } catch (err) {
        // Another request created the key concurrently: use theirs.
        if ((err as { code?: number }).code !== 11000) throw err;
      }
      doc = await this.model.findOne({ userId: new Types.ObjectId(userId) }).lean<UserKeyDoc>();
      if (!doc) throw new Error('data key creation failed');
    }

    const key = await this.wrapper.unwrap(doc.wrappedKey, doc.masterKeyId, userId);
    if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(userId, { key, expiresAt: Date.now() + CACHE_TTL_MS });
    return key;
  }
}
