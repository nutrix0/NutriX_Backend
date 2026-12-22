import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AppError, ErrorCode } from '../../core/http/errors.js';

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string | undefined;
}

export interface GoogleIdTokenVerifier {
  readonly enabled: boolean;
  verify(idToken: string): Promise<GoogleIdentity>;
}

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_JWKS_URL = new URL('https://www.googleapis.com/oauth2/v3/certs');

/** Verifies Google Sign-In ID tokens locally against Google's published keys (cached). */
export class JoseGoogleVerifier implements GoogleIdTokenVerifier {
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly clientIds: readonly string[],
    keys?: JWTVerifyGetKey,
  ) {
    this.keys = keys ?? createRemoteJWKSet(GOOGLE_JWKS_URL);
  }

  get enabled() {
    return this.clientIds.length > 0;
  }

  async verify(idToken: string): Promise<GoogleIdentity> {
    if (!this.enabled) {
      throw new AppError(404, ErrorCode.FEATURE_DISABLED, {
        detail: 'Google Sign-In is not configured on this server.',
      });
    }
    try {
      const { payload } = await jwtVerify(idToken, this.keys, {
        issuer: GOOGLE_ISSUERS,
        audience: [...this.clientIds],
        algorithms: ['RS256'],
      });
      const {
        sub,
        email,
        email_verified: emailVerified,
        name,
      } = payload as Record<string, unknown>;
      if (typeof sub !== 'string' || typeof email !== 'string') throw new Error('missing claims');
      return {
        sub,
        email: email.toLowerCase(),
        emailVerified: emailVerified === true,
        name: typeof name === 'string' ? name : undefined,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(401, ErrorCode.INVALID_TOKEN, {
        detail: 'Google sign-in token is invalid.',
      });
    }
  }
}
