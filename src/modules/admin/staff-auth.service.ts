import { createHash, randomBytes } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { jwtVerify, SignJWT } from 'jose';
import { Types, type Model } from 'mongoose';
import { hmacHex } from '../../core/crypto/keys.js';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import type { LoginThrottle } from '../auth/login-throttle.js';
import type { PasswordHasher } from '../auth/password.js';
import type { ClientContext, SessionService } from '../auth/session.service.js';
import type { TokenService } from '../auth/tokens.js';
import type { FieldCipher } from '../security/field-cipher.js';
import type { UserModel } from '../users/user.model.js';
import { hasPermission, PERMISSIONS, type Permission, type Role } from '../users/roles.js';
import type { AdminSessionDoc, StaffSecurityDoc } from './admin.models.js';
import {
  base32Decode,
  base32Encode,
  hashRecoveryCode,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
  verifyTotp,
} from './totp.js';

export const ADMIN_IDLE_TIMEOUT_MS = 30 * 60_000;
export const ADMIN_ABSOLUTE_TTL_MS = 8 * 3_600_000;
export const STEP_UP_TTL_MS = 5 * 60_000;
export const MFA_TOKEN_TTL_SEC = 10 * 60;
/** lastActivityAt is written at most this often (idle detection doesn't need more). */
const ACTIVITY_WRITE_MS = 60_000;

export interface AdminContext {
  userId: string;
  role: Role;
  sessionId: string;
  stepUpAt: Date | null;
  mfaAt: Date;
  ipHash?: string | undefined;
  requestId?: string | undefined;
}

declare module 'express-serve-static-core' {
  interface Request {
    admin?: AdminContext;
  }
}

export function adminOf(req: Request): AdminContext {
  if (!req.admin) throw new AppError(401, ErrorCode.MFA_REQUIRED);
  return req.admin;
}

export const permissionsOf = (role: Role): Permission[] =>
  PERMISSIONS.filter((p) => hasPermission(role, p));

interface UserLite {
  _id: Types.ObjectId;
  email: string;
  role: Role;
  status: 'active' | 'suspended' | 'pending_deletion';
  locale: 'en' | 'hi';
  passwordHash?: string;
}

export interface StaffAuthDeps {
  users: UserModel;
  security: Model<StaffSecurityDoc>;
  adminSessions: Model<AdminSessionDoc>;
  sessions: SessionService;
  tokens: TokenService;
  hasher: PasswordHasher;
  throttle: LoginThrottle;
  throttleKey: Buffer;
  cipher: FieldCipher;
  /** Signs the short-lived token between password and TOTP. */
  mfaTokenKey: Buffer;
  recoveryPepper: Buffer;
  logger: Logger;
  now?: () => Date;
}

export interface MfaChallenge {
  mfaRequired: true;
  mfaToken: string;
  expiresAt: string;
  enrolmentRequired: boolean;
  passwordChangeRequired: boolean;
}

const invalidCredentials = () => new AppError(401, ErrorCode.INVALID_CREDENTIALS);
const invalidCode = () =>
  new AppError(401, ErrorCode.INVALID_CODE, { detail: 'That code is not valid. Try a new one.' });

/**
 * Staff sign-in: password, then a TOTP code from an authenticator app (or a one-time recovery
 * code). Only then is an admin session created; admin routes require one. Sensitive actions
 * also need a fresh code ("step-up") within 5 minutes.
 */
export class StaffAuthService {
  constructor(private readonly deps: StaffAuthDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private async securityFor(userId: Types.ObjectId): Promise<StaffSecurityDoc> {
    const doc = await this.deps.security
      .findOneAndUpdate(
        { userId },
        { $setOnInsert: { userId, recoveryCodes: [], lastTotpStep: 0 } },
        { upsert: true, returnDocument: 'after' },
      )
      .lean<StaffSecurityDoc>();
    return doc;
  }

  private async signMfaToken(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const now = Math.floor(this.now().getTime() / 1000);
    const exp = now + MFA_TOKEN_TTL_SEC;
    const token = await new SignJWT({ purpose: 'admin-mfa' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .setJti(randomBytes(12).toString('base64url'))
      .sign(this.deps.mfaTokenKey);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  private async userFromMfaToken(token: string): Promise<UserLite> {
    let sub: string | undefined;
    try {
      const { payload } = await jwtVerify(token, this.deps.mfaTokenKey, {
        algorithms: ['HS256'],
        currentDate: this.now(),
      });
      if (payload.purpose !== 'admin-mfa') throw new Error('wrong purpose');
      sub = payload.sub;
    } catch {
      throw new AppError(401, ErrorCode.INVALID_TOKEN, {
        detail: 'This sign-in has expired. Start again with your password.',
      });
    }
    const user = sub && Types.ObjectId.isValid(sub) ? await this.loadStaff(sub) : null;
    if (!user) throw new AppError(401, ErrorCode.INVALID_TOKEN, { detail: 'Start again.' });
    return user;
  }

  private async loadStaff(userId: string, withPassword = false): Promise<UserLite | null> {
    const q = this.deps.users.findById(userId);
    if (withPassword) q.select('+passwordHash');
    const user = await q.lean<UserLite>();
    if (!user || user.role === 'user') return null;
    if (user.status !== 'active') {
      throw new AppError(403, ErrorCode.FORBIDDEN, { detail: 'This account is not active.' });
    }
    return user;
  }

  /** Step 1: email + password. Non-staff accounts get the same answer as a wrong password. */
  async login(email: string, password: string): Promise<MfaChallenge> {
    const key = hmacHex(this.deps.throttleKey, `admin:${email}`);
    const lockedFor = await this.deps.throttle.lockedFor(key);
    if (lockedFor > 0) {
      throw new AppError(429, ErrorCode.TOO_MANY_ATTEMPTS, {
        detail: 'Too many failed attempts. Try again later.',
        headers: { 'Retry-After': String(lockedFor) },
      });
    }
    const user = await this.deps.users.findOne({ email }).select('+passwordHash').lean<UserLite>();
    const ok = user?.passwordHash
      ? await this.deps.hasher.verify(user.passwordHash, password)
      : await this.deps.hasher.verifyDummy(password);
    if (!ok || !user || user.role === 'user') {
      await this.deps.throttle.recordFailure(key);
      throw invalidCredentials();
    }
    if (user.status !== 'active') {
      throw new AppError(403, ErrorCode.FORBIDDEN, { detail: 'This account is not active.' });
    }
    await this.deps.throttle.reset(key);
    const security = await this.securityFor(user._id);
    const { token, expiresAt } = await this.signMfaToken(user._id.toHexString());
    return {
      mfaRequired: true,
      mfaToken: token,
      expiresAt: expiresAt.toISOString(),
      enrolmentRequired: !security.totpConfirmedAt,
      passwordChangeRequired: security.passwordChangeRequired,
    };
  }

  /** First sign-in with a temporary password: set a real one before anything else. */
  async setInitialPassword(mfaToken: string, newPassword: string): Promise<MfaChallenge> {
    const user = await this.userFromMfaToken(mfaToken);
    const security = await this.securityFor(user._id);
    if (!security.passwordChangeRequired) {
      throw errors.conflict('No password change is pending. Use account settings to change it.');
    }
    const passwordHash = await this.deps.hasher.hash(newPassword);
    await this.deps.users.updateOne(
      { _id: user._id },
      { $set: { passwordHash, passwordChangedAt: this.now() } },
    );
    await this.deps.users.updateOne(
      { _id: user._id, 'authProviders.provider': { $ne: 'password' } },
      { $push: { authProviders: { provider: 'password', linkedAt: this.now() } } },
    );
    await this.deps.security.updateOne(
      { userId: user._id },
      { $set: { passwordChangeRequired: false } },
    );
    await this.deps.sessions.revokeAllForUser(user._id.toHexString(), 'password_change');
    const { token, expiresAt } = await this.signMfaToken(user._id.toHexString());
    return {
      mfaRequired: true,
      mfaToken: token,
      expiresAt: expiresAt.toISOString(),
      enrolmentRequired: !security.totpConfirmedAt,
      passwordChangeRequired: false,
    };
  }

  /** Starts (or restarts, until confirmed) authenticator enrolment. */
  async beginEnrolment(mfaToken: string): Promise<{ secret: string; otpauthUri: string }> {
    const user = await this.userFromMfaToken(mfaToken);
    const security = await this.securityFor(user._id);
    if (security.passwordChangeRequired)
      throw new AppError(409, ErrorCode.PASSWORD_CHANGE_REQUIRED);
    if (security.totpConfirmedAt) {
      throw errors.conflict('Two-step verification is already set up for this account.');
    }
    const secret = newTotpSecret();
    const userId = user._id.toHexString();
    const encrypted = await this.deps.cipher.encryptJson(
      userId,
      'staff.totp',
      base32Encode(secret),
    );
    await this.deps.security.updateOne(
      { userId: user._id, totpConfirmedAt: null },
      { $set: { totpSecret: encrypted, lastTotpStep: 0 } },
    );
    return { secret: base32Encode(secret), otpauthUri: otpauthUri(secret, user.email) };
  }

  private async secretOf(security: StaffSecurityDoc): Promise<Buffer | null> {
    if (!security.totpSecret) return null;
    const b32 = await this.deps.cipher.decryptJson<string>(
      security.userId.toHexString(),
      'staff.totp',
      security.totpSecret,
    );
    return base32Decode(b32);
  }

  /**
   * Checks a TOTP code (replays refused) or a recovery code (single use). Wrong codes count
   * towards a lockout. Returns how the user proved it.
   */
  private async checkSecondFactor(
    security: StaffSecurityDoc,
    proof: { code?: string | undefined; recoveryCode?: string | undefined },
  ): Promise<'otp' | 'recovery'> {
    const key = hmacHex(this.deps.throttleKey, `admin-mfa:${security.userId.toHexString()}`);
    const lockedFor = await this.deps.throttle.lockedFor(key);
    if (lockedFor > 0) {
      throw new AppError(429, ErrorCode.TOO_MANY_ATTEMPTS, {
        detail: 'Too many wrong codes. Try again later.',
        headers: { 'Retry-After': String(lockedFor) },
      });
    }
    if (proof.code) {
      const secret = await this.secretOf(security);
      const step = secret ? verifyTotp(secret, proof.code, this.now()) : null;
      if (step !== null) {
        const res = await this.deps.security.updateOne(
          { _id: security._id, lastTotpStep: { $lt: step } },
          { $set: { lastTotpStep: step } },
        );
        if (res.modifiedCount === 1) {
          await this.deps.throttle.reset(key);
          return 'otp';
        }
      }
    } else if (proof.recoveryCode && security.totpConfirmedAt) {
      const hash = hashRecoveryCode(proof.recoveryCode, this.deps.recoveryPepper);
      const res = await this.deps.security.updateOne(
        { _id: security._id, recoveryCodes: { $elemMatch: { hash, usedAt: null } } },
        { $set: { 'recoveryCodes.$.usedAt': this.now() } },
      );
      if (res.modifiedCount === 1) {
        await this.deps.throttle.reset(key);
        return 'recovery';
      }
    }
    await this.deps.throttle.recordFailure(key);
    throw invalidCode();
  }

  private async issueRecoveryCodes(securityId: Types.ObjectId): Promise<string[]> {
    const codes = newRecoveryCodes();
    await this.deps.security.updateOne(
      { _id: securityId },
      {
        $set: {
          recoveryCodes: codes.map((c) => ({
            hash: hashRecoveryCode(c, this.deps.recoveryPepper),
            usedAt: null,
          })),
        },
      },
    );
    return codes;
  }

  /** Step 2: the authenticator code (confirms enrolment the first time). Creates the session. */
  async verify(
    mfaToken: string,
    proof: { code?: string | undefined; recoveryCode?: string | undefined },
    ctx: ClientContext,
  ) {
    const user = await this.userFromMfaToken(mfaToken);
    const security = await this.securityFor(user._id);
    if (security.passwordChangeRequired)
      throw new AppError(409, ErrorCode.PASSWORD_CHANGE_REQUIRED);
    if (!security.totpSecret) {
      throw new AppError(409, ErrorCode.MFA_REQUIRED, {
        detail: 'Set up an authenticator app first (POST /v1/auth/mfa/enrol).',
      });
    }
    const method = await this.checkSecondFactor(security, proof);
    let recoveryCodes: string[] | null = null;
    if (!security.totpConfirmedAt) {
      await this.deps.security.updateOne(
        { _id: security._id },
        { $set: { totpConfirmedAt: this.now() } },
      );
      recoveryCodes = await this.issueRecoveryCodes(security._id);
    }
    const userId = user._id.toHexString();
    const now = this.now();
    const session = await this.deps.sessions.create(userId, ctx, {
      refreshMs: ADMIN_ABSOLUTE_TTL_MS,
      absoluteMs: ADMIN_ABSOLUTE_TTL_MS,
    });
    await this.deps.adminSessions.create({
      sessionId: new Types.ObjectId(session.sessionId),
      userId: user._id,
      amr: ['pwd', method],
      mfaAt: now,
      stepUpAt: null,
      lastActivityAt: now,
      absoluteExpiresAt: new Date(now.getTime() + ADMIN_ABSOLUTE_TTL_MS),
    });
    const access = await this.deps.tokens.signAccessToken({
      userId,
      sessionId: session.sessionId,
      role: user.role,
    });
    await this.deps.users.updateOne({ _id: user._id }, { $set: { lastLoginAt: now } });
    const remaining = await this.remainingRecoveryCodes(user._id);
    return {
      tokenType: 'Bearer' as const,
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt.toISOString(),
      refreshToken: session.refreshToken,
      refreshTokenExpiresAt: session.refreshExpiresAt.toISOString(),
      staff: this.staffView(user, now, now),
      recoveryCodes,
      recoveryCodesRemaining: remaining,
    };
  }

  private async remainingRecoveryCodes(userId: Types.ObjectId): Promise<number> {
    const doc = await this.deps.security.findOne({ userId }, { recoveryCodes: 1 }).lean<{
      recoveryCodes: { usedAt: Date | null }[];
    }>();
    return doc?.recoveryCodes.filter((c) => !c.usedAt).length ?? 0;
  }

  staffView(user: Pick<UserLite, '_id' | 'email' | 'role'>, mfaAt: Date, lastActivityAt: Date) {
    return {
      id: user._id.toHexString(),
      email: user.email,
      role: user.role,
      permissions: permissionsOf(user.role),
      idleTimeoutSec: ADMIN_IDLE_TIMEOUT_MS / 1000,
      sessionExpiresAt: new Date(mfaAt.getTime() + ADMIN_ABSOLUTE_TTL_MS).toISOString(),
      lastActivityAt: lastActivityAt.toISOString(),
    };
  }

  async me(admin: AdminContext) {
    const user = await this.loadStaff(admin.userId);
    if (!user) throw new AppError(403, ErrorCode.FORBIDDEN);
    const stepUpUntil = this.stepUpValidUntil(admin);
    return {
      ...this.staffView(user, admin.mfaAt, this.now()),
      stepUpValidUntil: stepUpUntil ? stepUpUntil.toISOString() : null,
      recoveryCodesRemaining: await this.remainingRecoveryCodes(user._id),
    };
  }

  private stepUpValidUntil(admin: Pick<AdminContext, 'stepUpAt' | 'mfaAt'>): Date | null {
    const last = Math.max(admin.stepUpAt?.getTime() ?? 0, admin.mfaAt.getTime());
    const until = last + STEP_UP_TTL_MS;
    return until > this.now().getTime() ? new Date(until) : null;
  }

  /** Re-confirms with a fresh code; sensitive actions then work for 5 minutes. */
  async stepUp(
    admin: AdminContext,
    proof: { code?: string | undefined; recoveryCode?: string | undefined },
  ) {
    const security = await this.deps.security
      .findOne({ userId: new Types.ObjectId(admin.userId) })
      .lean<StaffSecurityDoc>();
    if (!security?.totpConfirmedAt) throw new AppError(409, ErrorCode.MFA_REQUIRED);
    await this.checkSecondFactor(security, proof);
    const now = this.now();
    await this.deps.adminSessions.updateOne(
      { sessionId: new Types.ObjectId(admin.sessionId) },
      { $set: { stepUpAt: now } },
    );
    return { stepUpValidUntil: new Date(now.getTime() + STEP_UP_TTL_MS).toISOString() };
  }

  async regenerateRecoveryCodes(admin: AdminContext): Promise<{ recoveryCodes: string[] }> {
    const security = await this.securityFor(new Types.ObjectId(admin.userId));
    if (!security.totpConfirmedAt) throw new AppError(409, ErrorCode.MFA_REQUIRED);
    return { recoveryCodes: await this.issueRecoveryCodes(security._id) };
  }

  async logout(admin: AdminContext): Promise<void> {
    await this.endSession(admin.userId, admin.sessionId);
  }

  private async endSession(userId: string, sessionId: string) {
    await this.deps.adminSessions.deleteOne({ sessionId: new Types.ObjectId(sessionId) });
    await this.deps.sessions.revokeById(userId, sessionId, 'logout');
  }

  /** Forgets admin MFA state for a user's sessions (the sessions themselves are revoked elsewhere). */
  async dropAdminSessions(userId: string): Promise<void> {
    await this.deps.adminSessions.deleteMany({ userId: new Types.ObjectId(userId) });
  }

  /** Ends every admin session of a user (role change, removal, suspension). */
  async endAllSessions(userId: string): Promise<void> {
    await this.deps.adminSessions.deleteMany({ userId: new Types.ObjectId(userId) });
    await this.deps.sessions.revokeAllForUser(userId, 'admin');
  }

  /**
   * Guard for every /v1/admin route (after requireAuth): the session must be an admin session
   * that passed TOTP, not idle for 30 minutes nor older than 8 hours, and the account must still
   * be active staff. The role is read from the database, so changes apply immediately.
   */
  guard(hashIp: (req: Request) => string | undefined): RequestHandler {
    return async (req, _res, next) => {
      const auth = req.auth;
      if (!auth) throw new AppError(401, ErrorCode.UNAUTHORIZED);
      const session = Types.ObjectId.isValid(auth.sessionId)
        ? await this.deps.adminSessions
            .findOne({ sessionId: new Types.ObjectId(auth.sessionId) })
            .lean<AdminSessionDoc>()
        : null;
      if (!session || session.userId.toHexString() !== auth.userId) {
        throw new AppError(401, ErrorCode.MFA_REQUIRED, {
          detail: 'Sign in to the admin dashboard with your authenticator code.',
        });
      }
      const now = this.now().getTime();
      if (
        now - session.lastActivityAt.getTime() > ADMIN_IDLE_TIMEOUT_MS ||
        now >= session.absoluteExpiresAt.getTime()
      ) {
        await this.endSession(auth.userId, auth.sessionId);
        throw new AppError(401, ErrorCode.ADMIN_SESSION_EXPIRED, { detail: 'Sign in again.' });
      }
      const user = await this.deps.users
        .findById(auth.userId, { role: 1, status: 1 })
        .lean<{ role: Role; status: string }>();
      if (!user || user.role === 'user' || user.status !== 'active') {
        await this.endSession(auth.userId, auth.sessionId);
        throw new AppError(403, ErrorCode.FORBIDDEN, {
          detail: 'You no longer have admin access.',
        });
      }
      if (now - session.lastActivityAt.getTime() > ACTIVITY_WRITE_MS) {
        await this.deps.adminSessions.updateOne(
          { _id: session._id },
          { $set: { lastActivityAt: new Date(now) } },
        );
      }
      req.auth = { ...auth, role: user.role };
      req.admin = {
        userId: auth.userId,
        role: user.role,
        sessionId: auth.sessionId,
        stepUpAt: session.stepUpAt,
        mfaAt: session.mfaAt,
        ipHash: hashIp(req),
        requestId: typeof req.id === 'string' ? req.id : undefined,
      };
      next();
    };
  }

  /** Sensitive actions: a TOTP code within the last 5 minutes (sign-in counts). */
  requireStepUp(): RequestHandler {
    return (req, _res, next) => {
      if (!this.stepUpValidUntil(adminOf(req))) {
        throw new AppError(403, ErrorCode.STEP_UP_REQUIRED, {
          detail: 'Confirm with a code from your authenticator app (POST /v1/admin/step-up).',
        });
      }
      next();
    };
  }

  // ----- Accounts (bootstrap script, invites, role changes) ----------------------------------

  /** Marks an account as needing a new password and fresh TOTP enrolment. */
  async resetStaffSecurity(userId: Types.ObjectId, passwordChangeRequired: boolean) {
    await this.deps.security.updateOne(
      { userId },
      {
        $set: {
          totpSecret: null,
          totpConfirmedAt: null,
          lastTotpStep: 0,
          recoveryCodes: [],
          passwordChangeRequired,
        },
      },
      { upsert: true },
    );
  }

  async removeSecurity(userId: string) {
    await this.deps.security.deleteOne({ userId: new Types.ObjectId(userId) });
  }

  async deleteForUser(userId: string): Promise<void> {
    const uid = new Types.ObjectId(userId);
    await this.deps.adminSessions.deleteMany({ userId: uid });
    await this.deps.security.deleteMany({ userId: uid });
  }

  /** Random temporary password (shown once by the bootstrap script). */
  static temporaryPassword(): string {
    return randomBytes(18).toString('base64url');
  }

  static tokenHash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}
