import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import { ROLES, type Role } from '../users/roles.js';

export interface TokenServiceConfig {
  privateKeyPemBase64: string;
  keyId: string;
  previousPublicKeysJson: string;
  issuer: string;
  audience: string;
  accessTokenTtlSec: number;
}

export interface AccessClaims {
  userId: string;
  /** Session (device) id: lets a revoked session's access tokens be rejected early. */
  sessionId: string;
  role: Role;
}

const PreviousKeys = z.array(z.object({ kid: z.string().min(1), publicKey: z.string().min(40) }));

const pemFromBase64 = (b64: string) => Buffer.from(b64, 'base64').toString('utf8');

/** EdDSA (Ed25519) access tokens with key ids, so keys can be rotated without logging users out. */
export class TokenService {
  private readonly privateKey: KeyObject;
  private readonly publicKeys = new Map<string, KeyObject>();

  constructor(private readonly config: TokenServiceConfig) {
    this.privateKey = createPrivateKey(pemFromBase64(config.privateKeyPemBase64));
    if (this.privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('JWT_PRIVATE_KEY must be an Ed25519 key');
    }
    this.publicKeys.set(config.keyId, createPublicKey(this.privateKey));
    for (const { kid, publicKey } of PreviousKeys.parse(
      JSON.parse(config.previousPublicKeysJson),
    )) {
      this.publicKeys.set(kid, createPublicKey(pemFromBase64(publicKey)));
    }
  }

  async signAccessToken(claims: AccessClaims): Promise<{ token: string; expiresAt: Date }> {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + this.config.accessTokenTtlSec;
    const token = await new SignJWT({ sid: claims.sessionId, role: claims.role })
      .setProtectedHeader({ alg: 'EdDSA', kid: this.config.keyId, typ: 'JWT' })
      .setSubject(claims.userId)
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .sign(this.privateKey);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  async verifyAccessToken(token: string): Promise<AccessClaims> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(
        token,
        (header) => {
          const key = header.kid ? this.publicKeys.get(header.kid) : undefined;
          if (!key) throw new Error('unknown key id');
          return key;
        },
        { issuer: this.config.issuer, audience: this.config.audience, algorithms: ['EdDSA'] },
      ));
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) throw new AppError(401, ErrorCode.TOKEN_EXPIRED);
      throw new AppError(401, ErrorCode.INVALID_TOKEN);
    }
    const { sub, sid, role } = payload as JWTPayload & { sid?: unknown; role?: unknown };
    if (typeof sub !== 'string' || typeof sid !== 'string' || !ROLES.includes(role as Role)) {
      throw new AppError(401, ErrorCode.INVALID_TOKEN);
    }
    return { userId: sub, sessionId: sid, role: role as Role };
  }
}
