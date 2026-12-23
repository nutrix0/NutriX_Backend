import { createHash, randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import type { RevocationList } from './revocation.js';
import type { SessionDoc, SessionModel } from './session.model.js';

export interface DeviceInfo {
  platform?: 'android' | 'ios' | 'web' | 'unknown' | undefined;
  model?: string | undefined;
  appVersion?: string | undefined;
}

export interface ClientContext {
  device?: DeviceInfo | undefined;
  userAgent?: string | undefined;
  ipHash?: string | undefined;
}

export interface SessionConfig {
  refreshTtlDays: number;
  absoluteTtlDays: number;
  /** How long a revoked session id stays on the revocation list (≥ access token TTL). */
  accessTokenTtlSec: number;
}

type RevokeReason = NonNullable<SessionDoc['revokeReason']>;

const DAY_MS = 86_400_000;
const KEEP_PREVIOUS_HASHES = 20;

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export class SessionService {
  constructor(
    private readonly model: SessionModel,
    private readonly revocations: RevocationList,
    private readonly config: SessionConfig,
    private readonly logger: Logger,
  ) {}

  /** `ttl` shortens the session (admin sessions: 8 hours, no sliding beyond it). */
  async create(
    userId: string,
    ctx: ClientContext,
    ttl?: { refreshMs: number; absoluteMs: number },
  ) {
    const now = new Date();
    const refreshToken = newRefreshToken();
    const session = await this.model.create({
      userId: new Types.ObjectId(userId),
      currentTokenHash: hashRefreshToken(refreshToken),
      device: ctx.device ?? {},
      userAgent: ctx.userAgent?.slice(0, 300),
      ipHash: ctx.ipHash,
      lastUsedAt: now,
      expiresAt: new Date(now.getTime() + (ttl?.refreshMs ?? this.config.refreshTtlDays * DAY_MS)),
      absoluteExpiresAt: new Date(
        now.getTime() + (ttl?.absoluteMs ?? this.config.absoluteTtlDays * DAY_MS),
      ),
    });
    return { sessionId: session._id.toString(), refreshToken, refreshExpiresAt: session.expiresAt };
  }

  /**
   * Exchanges a refresh token for a new one (atomic). Presenting an already-rotated token
   * revokes the whole session, since the token was probably stolen.
   */
  async rotate(refreshToken: string, ctx: ClientContext) {
    const now = new Date();
    const hash = hashRefreshToken(refreshToken);
    const next = newRefreshToken();

    const rotated = await this.model
      .findOneAndUpdate(
        {
          currentTokenHash: hash,
          revokedAt: null,
          expiresAt: { $gt: now },
          absoluteExpiresAt: { $gt: now },
        },
        [
          {
            $set: {
              currentTokenHash: hashRefreshToken(next),
              previousTokenHashes: {
                $slice: [
                  { $concatArrays: ['$previousTokenHashes', [hash]] },
                  -KEEP_PREVIOUS_HASHES,
                ],
              },
              lastUsedAt: now,
              // Sliding expiry, never past the absolute limit.
              expiresAt: {
                $min: [
                  new Date(now.getTime() + this.config.refreshTtlDays * DAY_MS),
                  '$absoluteExpiresAt',
                ],
              },
              ...(ctx.ipHash ? { ipHash: ctx.ipHash } : {}),
              ...(ctx.device?.appVersion ? { 'device.appVersion': ctx.device.appVersion } : {}),
            },
          },
        ],
        { returnDocument: 'after', updatePipeline: true },
      )
      .lean<SessionDoc>();

    if (rotated) {
      return {
        userId: rotated.userId.toString(),
        sessionId: rotated._id.toString(),
        refreshToken: next,
        refreshExpiresAt: rotated.expiresAt,
      };
    }

    const reused = await this.model
      .findOne({ previousTokenHashes: hash, revokedAt: null })
      .lean<SessionDoc>();
    if (reused) {
      this.logger.warn(
        { sessionId: reused._id.toString(), userId: reused.userId.toString() },
        'refresh token reuse detected; revoking session',
      );
      await this.revokeIds([reused._id.toString()], 'token_reuse');
    }
    throw new AppError(401, ErrorCode.INVALID_REFRESH_TOKEN, {
      detail: 'Sign in again.',
    });
  }

  /** Revokes the session holding this refresh token (logout). Unknown tokens are ignored. */
  async revokeByToken(refreshToken: string, reason: RevokeReason): Promise<string | null> {
    const session = await this.model
      .findOne({ currentTokenHash: hashRefreshToken(refreshToken), revokedAt: null })
      .lean<SessionDoc>();
    if (!session) return null;
    await this.revokeIds([session._id.toString()], reason);
    return session._id.toString();
  }

  async revokeById(userId: string, sessionId: string, reason: RevokeReason): Promise<boolean> {
    if (!Types.ObjectId.isValid(sessionId)) return false;
    const session = await this.model
      .findOne({ _id: sessionId, userId: new Types.ObjectId(userId), revokedAt: null })
      .lean<SessionDoc>();
    if (!session) return false;
    await this.revokeIds([sessionId], reason);
    return true;
  }

  /** Revokes every active session of a user, optionally keeping one (e.g. the current device). */
  async revokeAllForUser(userId: string, reason: RevokeReason, exceptSessionId?: string) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId), revokedAt: null };
    if (exceptSessionId) filter._id = { $ne: new Types.ObjectId(exceptSessionId) };
    const ids = (await this.model.find(filter, { _id: 1 }).lean<{ _id: Types.ObjectId }[]>()).map(
      (s) => s._id.toString(),
    );
    await this.revokeIds(ids, reason);
    return ids.length;
  }

  async listActive(userId: string) {
    return this.model
      .find(
        {
          userId: new Types.ObjectId(userId),
          revokedAt: null,
          absoluteExpiresAt: { $gt: new Date() },
        },
        { device: 1, userAgent: 1, lastUsedAt: 1, createdAt: 1, expiresAt: 1 },
      )
      .sort({ lastUsedAt: -1 })
      .lean<(SessionDoc & { createdAt: Date })[]>();
  }

  private async revokeIds(ids: string[], reason: RevokeReason) {
    if (ids.length === 0) return;
    await this.model.updateMany(
      { _id: { $in: ids.map((id) => new Types.ObjectId(id)) }, revokedAt: null },
      { $set: { revokedAt: new Date(), revokeReason: reason } },
    );
    await this.revocations.revoke(ids, this.config.accessTokenTtlSec);
  }
}
