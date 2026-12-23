import type { ClientSession } from 'mongoose';
import { Types } from 'mongoose';
import { hmacHex } from '../../core/crypto/keys.js';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import type { Logger } from '../../core/logger.js';
import { ageOn } from '../../engine/age.js';
import type { ConsentService } from '../consents/consent.service.js';
import { currentNoticeVersion } from '../consents/consent.service.js';
import type { EmailOutbox } from '../email/email.outbox.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { UserModel } from '../users/user.model.js';
import {
  FREE_SUMMARY,
  toMe,
  type EntitlementSummary,
  type MeResponse,
  type UserWithId,
} from '../users/user.view.js';
import type { AuthCodeService } from './auth-code.service.js';
import type { Device, GoogleSignInRequest, RegisterRequest } from './auth.schemas.js';
import type { GoogleIdTokenVerifier } from './google.js';
import type { LoginThrottle } from './login-throttle.js';
import type { PasswordHasher } from './password.js';
import type { ClientContext, SessionService } from './session.service.js';
import type { TokenService } from './tokens.js';

export const MIN_AGE_YEARS = 18;
const MAX_AGE_YEARS = 100;

export interface RequestContext {
  locale: Locale;
  device?: Device | undefined;
  userAgent?: string | undefined;
  ipHash?: string | undefined;
}

export interface AuthTokens {
  tokenType: 'Bearer';
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

export interface RefreshResult extends AuthTokens {
  /** Set while the account is scheduled for deletion, so clients can show the cancel banner. */
  deletionScheduledFor: string | null;
}

export interface AuthResult extends AuthTokens {
  user: MeResponse;
  /** True when this request created the account. */
  created: boolean;
}

export type TransactionRunner = <T>(fn: (session: ClientSession) => Promise<T>) => Promise<T>;

export interface AuthServiceDeps {
  users: UserModel;
  hasher: PasswordHasher;
  tokens: TokenService;
  sessions: SessionService;
  codes: AuthCodeService;
  consents: ConsentService;
  profiles: ProfileService;
  outbox: EmailOutbox;
  throttle: LoginThrottle;
  google: GoogleIdTokenVerifier;
  transaction: TransactionRunner;
  /** Key for hashing emails in throttle keys, so Redis never holds addresses. */
  throttleKey: Buffer;
  codeTtlMinutes: number;
  logger: Logger;
  /** When the user's account is scheduled for deletion (privacy module), or null. */
  deletionScheduledFor?: (userId: string) => Promise<Date | null>;
  /** Free or Premium (billing module); everyone is free without it. */
  entitlementSummary?: (userId: string) => Promise<EntitlementSummary>;
  /** Called on sign-in and token refresh (analytics: daily active users). Never blocks auth. */
  onActivity?: (userId: string) => Promise<void>;
}

function parseDob(dob: string): Date {
  const date = new Date(`${dob}T00:00:00Z`);
  const age = ageOn(date, new Date());
  if (age < MIN_AGE_YEARS) {
    throw new AppError(403, ErrorCode.AGE_RESTRICTED, {
      detail: `NutriX is only available to people aged ${MIN_AGE_YEARS} or over.`,
    });
  }
  if (age > MAX_AGE_YEARS) {
    throw errors.validation([{ path: 'body.dob', message: 'check the year of birth' }]);
  }
  return date;
}

function assertCurrentVersions(consents: { termsVersion: string; privacyNoticeVersion: string }) {
  const fieldErrors = [];
  if (consents.termsVersion !== currentNoticeVersion('terms')) {
    fieldErrors.push({
      path: 'body.consents.termsVersion',
      message: `must be the current version (${currentNoticeVersion('terms')})`,
    });
  }
  if (consents.privacyNoticeVersion !== currentNoticeVersion('privacy_notice')) {
    fieldErrors.push({
      path: 'body.consents.privacyNoticeVersion',
      message: `must be the current version (${currentNoticeVersion('privacy_notice')})`,
    });
  }
  if (fieldErrors.length) {
    throw new AppError(409, ErrorCode.NOTICE_VERSION_MISMATCH, {
      detail: 'Show the user the current terms and privacy notice, then retry.',
      errors: fieldErrors,
    });
  }
}

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

const invalidCredentials = () => new AppError(401, ErrorCode.INVALID_CREDENTIALS);

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  private clientContext(ctx: RequestContext): ClientContext {
    return { device: ctx.device, userAgent: ctx.userAgent, ipHash: ctx.ipHash };
  }

  private async loadUser(userId: string): Promise<UserWithId> {
    const user = await this.deps.users.findById(userId).lean<UserWithId>();
    if (!user)
      throw new AppError(401, ErrorCode.INVALID_TOKEN, { detail: 'Account no longer exists.' });
    return user;
  }

  private assertActive(user: UserWithId) {
    if (user.status === 'suspended') {
      throw new AppError(403, ErrorCode.ACCOUNT_SUSPENDED, {
        detail: 'This account is suspended. Contact support.',
      });
    }
  }

  private async deletionDate(user: UserWithId): Promise<Date | null> {
    if (user.status !== 'pending_deletion' || !this.deps.deletionScheduledFor) return null;
    return this.deps.deletionScheduledFor(user._id.toString());
  }

  private async view(user: UserWithId): Promise<MeResponse> {
    const userId = user._id.toString();
    const [profile, deletion, entitlement] = await Promise.all([
      this.deps.profiles.summary(userId),
      this.deletionDate(user),
      this.deps.entitlementSummary?.(userId) ?? Promise.resolve(FREE_SUMMARY),
    ]);
    return toMe(user, profile, deletion, entitlement);
  }

  async me(userId: string): Promise<MeResponse> {
    return this.view(await this.loadUser(userId));
  }

  private async issue(
    user: UserWithId,
    ctx: RequestContext,
    created: boolean,
  ): Promise<AuthResult> {
    const userId = user._id.toString();
    const session = await this.deps.sessions.create(userId, this.clientContext(ctx));
    const access = await this.deps.tokens.signAccessToken({
      userId,
      sessionId: session.sessionId,
      role: user.role,
    });
    await this.deps.users.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    this.activity(userId);
    return {
      tokenType: 'Bearer',
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt.toISOString(),
      refreshToken: session.refreshToken,
      refreshTokenExpiresAt: session.refreshExpiresAt.toISOString(),
      user: await this.view(user),
      created,
    };
  }

  /** Creates the user, their required consents and an empty profile in one transaction. */
  private async createAccount(
    input: {
      email: string;
      dob: Date;
      locale: Locale;
      timezone?: string | undefined;
      passwordHash?: string;
      google?: { sub: string };
      emailVerified: boolean;
    },
    ctx: RequestContext,
  ): Promise<UserWithId> {
    const now = new Date();
    try {
      const userId = await this.deps.transaction(async (session) => {
        const [user] = await this.deps.users.create(
          [
            {
              email: input.email,
              dob: input.dob,
              locale: input.locale,
              ...(input.timezone ? { timezone: input.timezone } : {}),
              emailVerifiedAt: input.emailVerified ? now : null,
              ...(input.passwordHash
                ? { passwordHash: input.passwordHash, passwordChangedAt: now }
                : {}),
              authProviders: [
                ...(input.passwordHash ? [{ provider: 'password' as const, linkedAt: now }] : []),
                ...(input.google
                  ? [
                      {
                        provider: 'google' as const,
                        providerUserId: input.google.sub,
                        linkedAt: now,
                      },
                    ]
                  : []),
              ],
            },
          ],
          { session },
        );
        if (!user) throw new Error('user insert returned nothing');
        const id = user._id.toString();
        const consentCtx = {
          locale: ctx.locale,
          channel: ctx.device?.platform ?? 'unknown',
          ipHash: ctx.ipHash,
        };
        for (const purpose of ['terms', 'privacy_notice'] as const) {
          await this.deps.consents.record(
            id,
            purpose,
            true,
            currentNoticeVersion(purpose),
            consentCtx,
            session,
          );
        }
        await this.deps.profiles.createEmpty(id, session);
        return id;
      });
      return await this.loadUser(userId);
    } catch (err) {
      if (isDuplicateKey(err)) {
        throw new AppError(409, ErrorCode.EMAIL_ALREADY_REGISTERED, {
          detail: 'An account with this email already exists. Sign in or reset your password.',
        });
      }
      throw err;
    }
  }

  async register(input: RegisterRequest, ctx: RequestContext): Promise<AuthResult> {
    const dob = parseDob(input.dob);
    assertCurrentVersions(input.consents);
    if (await this.deps.users.exists({ email: input.email })) {
      throw new AppError(409, ErrorCode.EMAIL_ALREADY_REGISTERED, {
        detail: 'An account with this email already exists. Sign in or reset your password.',
      });
    }
    const passwordHash = await this.deps.hasher.hash(input.password);
    const user = await this.createAccount(
      {
        email: input.email,
        dob,
        locale: input.locale ?? ctx.locale,
        timezone: input.timezone,
        passwordHash,
        emailVerified: false,
      },
      ctx,
    );
    await this.sendVerificationCode(user).catch((err: unknown) => {
      // The account exists either way; the user can request another code.
      this.deps.logger.error(
        { err, userId: user._id.toString() },
        'could not send verification email',
      );
    });
    return this.issue(user, ctx, true);
  }

  async login(email: string, password: string, ctx: RequestContext): Promise<AuthResult> {
    const throttleKey = hmacHex(this.deps.throttleKey, email);
    const lockedFor = await this.deps.throttle.lockedFor(throttleKey);
    if (lockedFor > 0) {
      throw new AppError(429, ErrorCode.TOO_MANY_ATTEMPTS, {
        detail: 'Too many failed sign-in attempts. Try again later or reset your password.',
        headers: { 'Retry-After': String(lockedFor) },
      });
    }

    const user = await this.deps.users
      .findOne({ email })
      .select('+passwordHash')
      .lean<UserWithId & { passwordHash?: string }>();
    const ok = user?.passwordHash
      ? await this.deps.hasher.verify(user.passwordHash, password)
      : await this.deps.hasher.verifyDummy(password);
    if (!ok || !user) {
      await this.deps.throttle.recordFailure(throttleKey);
      throw invalidCredentials();
    }
    await this.deps.throttle.reset(throttleKey);
    this.assertActive(user);
    return this.issue(user, ctx, false);
  }

  async google(input: GoogleSignInRequest, ctx: RequestContext): Promise<AuthResult> {
    const identity = await this.deps.google.verify(input.idToken);
    if (!identity.emailVerified) {
      throw new AppError(401, ErrorCode.INVALID_TOKEN, {
        detail: 'Your Google account email is not verified.',
      });
    }

    const linked = await this.deps.users
      .findOne({
        authProviders: { $elemMatch: { provider: 'google', providerUserId: identity.sub } },
      })
      .lean<UserWithId>();
    if (linked) {
      this.assertActive(linked);
      return this.issue(linked, ctx, false);
    }

    const byEmail = await this.deps.users.findOne({ email: identity.email }).lean<UserWithId>();
    if (byEmail) {
      this.assertActive(byEmail);
      const userId = byEmail._id.toString();
      const now = new Date();
      if (!byEmail.emailVerifiedAt) {
        // Someone may have registered this address without owning it ("pre-account hijacking").
        // Google just proved who owns it, so drop the unproven password and end its sessions.
        await this.deps.users.updateOne(
          { _id: byEmail._id },
          {
            $unset: { passwordHash: 1, passwordChangedAt: 1 },
            $pull: { authProviders: { provider: 'password' } },
          },
        );
        await this.deps.sessions.revokeAllForUser(userId, 'account_claimed');
        this.deps.logger.warn(
          { userId },
          'google sign-in claimed an unverified account; password removed',
        );
      }
      await this.deps.users.updateOne(
        { _id: byEmail._id },
        {
          $push: {
            authProviders: { provider: 'google', providerUserId: identity.sub, linkedAt: now },
          },
          $set: { emailVerifiedAt: byEmail.emailVerifiedAt ?? now },
        },
      );
      return this.issue(await this.loadUser(userId), ctx, false);
    }

    // New account: needs the same age gate and consents as email registration.
    const missing = [];
    if (!input.dob) missing.push({ path: 'body.dob', message: 'required to create a new account' });
    if (!input.consents) {
      missing.push({ path: 'body.consents', message: 'required to create a new account' });
    }
    if (missing.length || !input.dob || !input.consents) {
      throw errors.validation(
        missing,
        'No NutriX account uses this Google account yet. Send dob and consents to create one.',
      );
    }
    const dob = parseDob(input.dob);
    assertCurrentVersions(input.consents);
    const user = await this.createAccount(
      {
        email: identity.email,
        dob,
        locale: input.locale ?? ctx.locale,
        timezone: input.timezone,
        google: { sub: identity.sub },
        emailVerified: true,
      },
      ctx,
    );
    return this.issue(user, ctx, true);
  }

  async refresh(refreshToken: string, ctx: RequestContext): Promise<RefreshResult> {
    const rotated = await this.deps.sessions.rotate(refreshToken, this.clientContext(ctx));
    const user = await this.deps.users.findById(rotated.userId).lean<UserWithId>();
    if (!user || user.status === 'suspended') {
      await this.deps.sessions.revokeById(rotated.userId, rotated.sessionId, 'account_suspended');
      throw new AppError(401, ErrorCode.INVALID_REFRESH_TOKEN, { detail: 'Sign in again.' });
    }
    const access = await this.deps.tokens.signAccessToken({
      userId: rotated.userId,
      sessionId: rotated.sessionId,
      role: user.role,
    });
    this.activity(rotated.userId);
    return {
      tokenType: 'Bearer',
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt.toISOString(),
      refreshToken: rotated.refreshToken,
      refreshTokenExpiresAt: rotated.refreshExpiresAt.toISOString(),
      deletionScheduledFor: (await this.deletionDate(user))?.toISOString() ?? null,
    };
  }

  private activity(userId: string) {
    void this.deps.onActivity?.(userId).catch((err: unknown) => {
      this.deps.logger.warn({ err, userId }, 'could not record activity');
    });
  }

  async logout(refreshToken: string): Promise<void> {
    await this.deps.sessions.revokeByToken(refreshToken, 'logout');
  }

  async logoutAll(userId: string): Promise<number> {
    return this.deps.sessions.revokeAllForUser(userId, 'logout_all');
  }

  private async sendVerificationCode(user: UserWithId) {
    const { code } = await this.deps.codes.issue(user._id.toString(), 'verify_email');
    await this.deps.outbox.enqueue({
      template: 'verify_email',
      to: user.email,
      locale: user.locale,
      data: { code, ttlMinutes: this.deps.codeTtlMinutes },
    });
  }

  async requestEmailVerification(userId: string): Promise<{ alreadyVerified: boolean }> {
    const user = await this.loadUser(userId);
    if (user.emailVerifiedAt) return { alreadyVerified: true };
    await this.sendVerificationCode(user);
    return { alreadyVerified: false };
  }

  async confirmEmailVerification(userId: string, code: string): Promise<MeResponse> {
    const user = await this.loadUser(userId);
    if (!user.emailVerifiedAt) {
      await this.deps.codes.consume(userId, 'verify_email', code);
      await this.deps.users.updateOne({ _id: user._id }, { $set: { emailVerifiedAt: new Date() } });
    }
    return this.me(userId);
  }

  /** Always succeeds from the caller's point of view, so it can't reveal which emails exist. */
  async forgotPassword(email: string): Promise<void> {
    const user = await this.deps.users.findOne({ email }).lean<UserWithId>();
    // Accounts awaiting deletion can still reset a password, to sign in and cancel.
    if (!user || user.status === 'suspended') return;
    try {
      const { code } = await this.deps.codes.issue(user._id.toString(), 'reset_password');
      await this.deps.outbox.enqueue({
        template: 'reset_password',
        to: user.email,
        locale: user.locale,
        data: { code, ttlMinutes: this.deps.codeTtlMinutes },
      });
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.TOO_MANY_ATTEMPTS) return;
      throw err;
    }
  }

  /** Sets a new password from an emailed code and signs out every device. */
  async resetPassword(email: string, code: string, newPassword: string): Promise<void> {
    const user = await this.deps.users.findOne({ email }).lean<UserWithId>();
    if (!user) throw new AppError(400, ErrorCode.INVALID_CODE);
    const userId = user._id.toString();
    await this.deps.codes.consume(userId, 'reset_password', code);
    await this.setPassword(user, newPassword, { verifyEmail: true });
    await this.deps.sessions.revokeAllForUser(userId, 'password_reset');
    await this.deps.throttle.reset(hmacHex(this.deps.throttleKey, email));
    await this.notifyPasswordChanged(user);
  }

  async changePassword(auth: { userId: string; sessionId: string }, current: string, next: string) {
    const user = await this.deps.users
      .findById(auth.userId)
      .select('+passwordHash')
      .lean<UserWithId & { passwordHash?: string }>();
    if (!user) throw new AppError(401, ErrorCode.INVALID_TOKEN);
    if (!user.passwordHash) {
      throw new AppError(409, ErrorCode.CONFLICT, {
        detail: 'This account has no password yet. Use "Forgot password" to set one.',
      });
    }
    if (!(await this.deps.hasher.verify(user.passwordHash, current))) {
      throw new AppError(400, ErrorCode.INVALID_CREDENTIALS, {
        detail: 'Current password is incorrect.',
        errors: [{ path: 'body.currentPassword', message: 'is incorrect' }],
      });
    }
    await this.setPassword(user, next, { verifyEmail: false });
    const revoked = await this.deps.sessions.revokeAllForUser(
      auth.userId,
      'password_change',
      auth.sessionId,
    );
    await this.notifyPasswordChanged(user);
    return { otherSessionsRevoked: revoked };
  }

  /**
   * Confirms it's really the account holder before a destructive action (account deletion):
   * the password for accounts that have one, otherwise an emailed `delete_account` code.
   * Wrong passwords count towards the same lockout as sign-in.
   */
  async reauthenticate(
    userId: string,
    proof: { password?: string | undefined; code?: string | undefined },
  ) {
    const user = await this.deps.users
      .findById(userId)
      .select('+passwordHash')
      .lean<UserWithId & { passwordHash?: string }>();
    if (!user) throw new AppError(401, ErrorCode.INVALID_TOKEN);
    if (user.passwordHash) {
      if (!proof.password) {
        throw errors.validation([
          { path: 'body.password', message: 'enter your password to confirm' },
        ]);
      }
      const throttleKey = hmacHex(this.deps.throttleKey, user.email);
      const lockedFor = await this.deps.throttle.lockedFor(throttleKey);
      if (lockedFor > 0) {
        throw new AppError(429, ErrorCode.TOO_MANY_ATTEMPTS, {
          detail: 'Too many wrong passwords. Try again later.',
          headers: { 'Retry-After': String(lockedFor) },
        });
      }
      if (!(await this.deps.hasher.verify(user.passwordHash, proof.password))) {
        await this.deps.throttle.recordFailure(throttleKey);
        throw new AppError(400, ErrorCode.INVALID_CREDENTIALS, {
          detail: 'The password is incorrect.',
          errors: [{ path: 'body.password', message: 'is incorrect' }],
        });
      }
      await this.deps.throttle.reset(throttleKey);
      return user;
    }
    if (!proof.code) {
      throw errors.validation([
        {
          path: 'body.code',
          message: 'request a code with POST /v1/privacy/deletion/code, then send it here',
        },
      ]);
    }
    await this.deps.codes.consume(userId, 'delete_account', proof.code);
    return user;
  }

  /** Emails a `delete_account` code to accounts that have no password (Google only). */
  async sendDeleteAccountCode(userId: string): Promise<{ expiresAt: Date }> {
    const user = await this.loadUser(userId);
    if (user.authProviders.some((p) => p.provider === 'password')) {
      throw new AppError(409, ErrorCode.CONFLICT, {
        detail: 'This account has a password: confirm with your password instead of a code.',
      });
    }
    const { code, expiresAt } = await this.deps.codes.issue(userId, 'delete_account');
    await this.deps.outbox.enqueue({
      template: 'delete_account_code',
      to: user.email,
      locale: user.locale,
      data: { code, ttlMinutes: this.deps.codeTtlMinutes },
    });
    return { expiresAt };
  }

  private async setPassword(user: UserWithId, password: string, opts: { verifyEmail: boolean }) {
    if (password.toLowerCase() === user.email) {
      throw errors.validation([
        { path: 'body.newPassword', message: 'must not be the same as your email' },
      ]);
    }
    const now = new Date();
    const hasPasswordProvider = user.authProviders.some((p) => p.provider === 'password');
    await this.deps.users.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordHash: await this.deps.hasher.hash(password),
          passwordChangedAt: now,
          ...(opts.verifyEmail && !user.emailVerifiedAt ? { emailVerifiedAt: now } : {}),
        },
        ...(hasPasswordProvider
          ? {}
          : { $push: { authProviders: { provider: 'password', linkedAt: now } } }),
      },
    );
  }

  private async notifyPasswordChanged(user: UserWithId) {
    await this.deps.outbox
      .enqueue({
        template: 'password_changed',
        to: user.email,
        locale: user.locale,
        data: { at: new Date().toISOString() },
      })
      .catch((err: unknown) => {
        this.deps.logger.error(
          { err, userId: user._id.toString() },
          'could not queue password-changed email',
        );
      });
  }

  async updatePreferences(
    userId: string,
    changes: {
      locale?: Locale | undefined;
      timezone?: string | undefined;
      units?: 'metric' | 'imperial' | undefined;
    },
  ): Promise<MeResponse> {
    const $set: Record<string, string> = {};
    if (changes.locale) $set.locale = changes.locale;
    if (changes.timezone) $set.timezone = changes.timezone;
    if (changes.units) $set.units = changes.units;
    if (Object.keys($set).length) {
      await this.deps.users.updateOne({ _id: new Types.ObjectId(userId) }, { $set });
    }
    return this.me(userId);
  }
}
