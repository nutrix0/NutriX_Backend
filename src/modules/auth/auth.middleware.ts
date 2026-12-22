import type { RequestHandler } from 'express';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import { hasPermission, type Permission, type Role } from '../users/roles.js';
import type { RevocationList } from './revocation.js';
import type { TokenService } from './tokens.js';

export interface AuthContext {
  userId: string;
  sessionId: string;
  role: Role;
}

export type AuthGuard = RequestHandler;

/** Requires `Authorization: Bearer <access token>` for a session that hasn't been revoked. */
export function requireAuth(tokens: TokenService, revocations: RevocationList): AuthGuard {
  return async (req, _res, next) => {
    const header = req.headers.authorization;
    const match = header?.match(/^Bearer ([A-Za-z0-9._~+/-]+=*)$/);
    if (!match?.[1]) {
      throw new AppError(401, ErrorCode.UNAUTHORIZED, {
        detail: 'Send an access token as "Authorization: Bearer <token>".',
        headers: { 'WWW-Authenticate': 'Bearer' },
      });
    }
    const claims = await tokens.verifyAccessToken(match[1]);
    if (await revocations.isRevoked(claims.sessionId)) {
      throw new AppError(401, ErrorCode.INVALID_TOKEN, {
        detail: 'This session has ended. Sign in again.',
      });
    }
    req.auth = claims;
    next();
  };
}

/** Use after `requireAuth`. */
export function requirePermission(permission: Permission): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth || !hasPermission(req.auth.role, permission)) {
      throw new AppError(403, ErrorCode.FORBIDDEN);
    }
    next();
  };
}

/** The authenticated user, for handlers mounted behind `requireAuth`. */
export function authOf(req: { auth?: AuthContext | undefined }): AuthContext {
  if (!req.auth) throw new AppError(401, ErrorCode.UNAUTHORIZED);
  return req.auth;
}
