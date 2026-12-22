import { randomInt, timingSafeEqual } from 'node:crypto';
import { Types } from 'mongoose';
import { hmacHex } from '../../core/crypto/keys.js';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { AuthCodeDoc, AuthCodeModel, CodePurpose } from './auth-code.model.js';

export interface AuthCodeConfig {
  ttlMinutes: number;
  maxAttempts: number;
  /** Minimum seconds between two codes for the same purpose. */
  resendCooldownSec: number;
}

export const DEFAULT_AUTH_CODE_CONFIG: AuthCodeConfig = {
  ttlMinutes: 15,
  maxAttempts: 5,
  resendCooldownSec: 60,
};

/** Issues and checks 6-digit email codes. Codes are stored as HMACs, never in the clear. */
export class AuthCodeService {
  constructor(
    private readonly model: AuthCodeModel,
    private readonly hmacKey: Buffer,
    private readonly config: AuthCodeConfig = DEFAULT_AUTH_CODE_CONFIG,
  ) {}

  private hash(userId: string, purpose: CodePurpose, code: string) {
    return hmacHex(this.hmacKey, `${purpose}:${userId}:${code}`);
  }

  /** Creates a new code (invalidating older ones). Throws TOO_MANY_ATTEMPTS during the cooldown. */
  async issue(userId: string, purpose: CodePurpose): Promise<{ code: string; expiresAt: Date }> {
    const uid = new Types.ObjectId(userId);
    const last = await this.model
      .findOne({ userId: uid, purpose })
      .sort({ createdAt: -1 })
      .lean<AuthCodeDoc>();
    if (last) {
      const waitSec = Math.ceil(
        (last.createdAt.getTime() + this.config.resendCooldownSec * 1000 - Date.now()) / 1000,
      );
      if (waitSec > 0) {
        throw new AppError(429, ErrorCode.TOO_MANY_ATTEMPTS, {
          detail: `Please wait ${waitSec}s before requesting another code.`,
          headers: { 'Retry-After': String(waitSec) },
        });
      }
    }

    await this.model.updateMany(
      { userId: uid, purpose, consumedAt: null },
      { $set: { consumedAt: new Date() } },
    );
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = new Date(Date.now() + this.config.ttlMinutes * 60_000);
    await this.model.create({
      userId: uid,
      purpose,
      codeHash: this.hash(userId, purpose, code),
      expiresAt,
    });
    return { code, expiresAt };
  }

  /** Consumes the code if it matches. Each wrong guess counts; the code dies after `maxAttempts`. */
  async consume(userId: string, purpose: CodePurpose, code: string): Promise<void> {
    const active = await this.model
      .findOneAndUpdate(
        {
          userId: new Types.ObjectId(userId),
          purpose,
          consumedAt: null,
          expiresAt: { $gt: new Date() },
          attempts: { $lt: this.config.maxAttempts },
        },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after', sort: { createdAt: -1 } },
      )
      .lean<AuthCodeDoc>();

    const expected = Buffer.from(active?.codeHash ?? '', 'hex');
    const actual = Buffer.from(this.hash(userId, purpose, code), 'hex');
    const matches =
      active !== null && expected.length === actual.length && timingSafeEqual(expected, actual);
    if (!matches) {
      throw new AppError(400, ErrorCode.INVALID_CODE, {
        detail: 'The code is wrong or has expired. Request a new one if needed.',
      });
    }
    await this.model.updateOne({ _id: active._id }, { $set: { consumedAt: new Date() } });
  }
}
