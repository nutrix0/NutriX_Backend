import type { Request } from 'express';
import mongoose from 'mongoose';
import type { Env } from './config/env.js';
import { LocalKeyWrapper } from './core/crypto/envelope.js';
import { deriveKey } from './core/crypto/keys.js';
import { ipHasher } from './core/http/context.js';
import type { Logger } from './core/logger.js';
import { AuthCode } from './modules/auth/auth-code.model.js';
import { AuthCodeService, DEFAULT_AUTH_CODE_CONFIG } from './modules/auth/auth-code.service.js';
import { requireAuth, type AuthGuard } from './modules/auth/auth.middleware.js';
import { AuthService, type TransactionRunner } from './modules/auth/auth.service.js';
import { JoseGoogleVerifier, type GoogleIdTokenVerifier } from './modules/auth/google.js';
import type { LoginThrottle } from './modules/auth/login-throttle.js';
import { PasswordHasher } from './modules/auth/password.js';
import type { RevocationList } from './modules/auth/revocation.js';
import { Session } from './modules/auth/session.model.js';
import { SessionService } from './modules/auth/session.service.js';
import { TokenService } from './modules/auth/tokens.js';
import { Consent } from './modules/consents/consent.model.js';
import { ConsentService } from './modules/consents/consent.service.js';
import type { EmailOutbox } from './modules/email/email.outbox.js';
import { HealthProfile } from './modules/health/health-profile.model.js';
import { HealthProfileService } from './modules/health/health-profile.service.js';
import { LegalDocuments } from './modules/legal/legal-documents.js';
import { Profile } from './modules/profile/profile.model.js';
import { ProfileService } from './modules/profile/profile.service.js';
import { FieldCipher } from './modules/security/field-cipher.js';
import { TargetsRecord } from './modules/targets/targets.model.js';
import { TARGET_INPUT_STEPS, TargetsService } from './modules/targets/targets.service.js';
import { UserKey } from './modules/security/user-key.model.js';
import { User } from './modules/users/user.model.js';

export type ServicesEnv = Pick<
  Env,
  | 'JWT_PRIVATE_KEY'
  | 'JWT_KEY_ID'
  | 'JWT_PREVIOUS_PUBLIC_KEYS'
  | 'JWT_ISSUER'
  | 'JWT_AUDIENCE'
  | 'ACCESS_TOKEN_TTL_SEC'
  | 'REFRESH_TOKEN_TTL_DAYS'
  | 'REFRESH_TOKEN_ABSOLUTE_DAYS'
  | 'DATA_ENCRYPTION_MASTER_KEY'
  | 'DATA_ENCRYPTION_KEY_ID'
  | 'PASSWORD_HASH_MEMORY_KIB'
  | 'PASSWORD_HASH_TIME_COST'
  | 'GOOGLE_OAUTH_CLIENT_IDS'
  | 'AUTH_REGISTER_LIMIT_PER_HOUR'
>;

/** Things that talk to Redis, queues or the network; swapped for in-memory fakes in tests. */
export interface Adapters {
  revocations: RevocationList;
  throttle: LoginThrottle;
  outbox: EmailOutbox;
  google?: GoogleIdTokenVerifier;
  transaction?: TransactionRunner;
}

export interface Services {
  auth: AuthService;
  sessions: SessionService;
  consents: ConsentService;
  profiles: ProfileService;
  health: HealthProfileService;
  targets: TargetsService;
  legal: LegalDocuments;
  requireAuth: AuthGuard;
  hashIp: (req: Request) => string | undefined;
  registerLimitPerHour: number;
}

export const mongooseTransaction: TransactionRunner = (fn) => mongoose.connection.transaction(fn);

/** Composition root: builds every application service from config and adapters. */
export function buildServices(env: ServicesEnv, logger: Logger, adapters: Adapters): Services {
  const tokens = new TokenService({
    privateKeyPemBase64: env.JWT_PRIVATE_KEY,
    keyId: env.JWT_KEY_ID,
    previousPublicKeysJson: env.JWT_PREVIOUS_PUBLIC_KEYS,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTokenTtlSec: env.ACCESS_TOKEN_TTL_SEC,
  });
  const sessions = new SessionService(
    Session,
    adapters.revocations,
    {
      refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
      absoluteTtlDays: env.REFRESH_TOKEN_ABSOLUTE_DAYS,
      accessTokenTtlSec: env.ACCESS_TOKEN_TTL_SEC,
    },
    logger,
  );
  const consents = new ConsentService(Consent);
  const profiles = new ProfileService(Profile);
  const cipher = new FieldCipher(
    UserKey,
    new LocalKeyWrapper(env.DATA_ENCRYPTION_MASTER_KEY, env.DATA_ENCRYPTION_KEY_ID),
  );
  const health = new HealthProfileService(HealthProfile, cipher, consents);
  const targets = new TargetsService({ model: TargetsRecord, profiles, users: User, health });

  // Targets follow the inputs they're computed from.
  profiles.onChange(async (userId, change) => {
    if (change.completedNow) {
      await targets.refresh(userId, 'onboarding');
    } else if (
      change.onboardingCompleted &&
      change.steps.some((s) => TARGET_INPUT_STEPS.includes(s))
    ) {
      await targets.refresh(
        userId,
        change.steps.includes('goal') ? 'goal_change' : 'profile_update',
      );
    }
  });
  health.onChange(async (userId) => {
    await targets.refresh(userId, 'health_update');
  });
  // Withdrawing health consent erases health answers and every target computed from them.
  consents.onWithdraw('health_data_processing', async (userId) => {
    await health.deleteForUser(userId);
    await targets.purgeHealthInfluenced(userId);
  });

  const auth = new AuthService({
    users: User,
    hasher: new PasswordHasher({
      memoryCostKiB: env.PASSWORD_HASH_MEMORY_KIB,
      timeCost: env.PASSWORD_HASH_TIME_COST,
    }),
    tokens,
    sessions,
    codes: new AuthCodeService(AuthCode, deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'auth-codes')),
    consents,
    profiles,
    outbox: adapters.outbox,
    throttle: adapters.throttle,
    google: adapters.google ?? new JoseGoogleVerifier(env.GOOGLE_OAUTH_CLIENT_IDS),
    transaction: adapters.transaction ?? mongooseTransaction,
    throttleKey: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'login-throttle'),
    codeTtlMinutes: DEFAULT_AUTH_CODE_CONFIG.ttlMinutes,
    logger,
  });

  return {
    auth,
    sessions,
    consents,
    profiles,
    health,
    targets,
    legal: new LegalDocuments(),
    requireAuth: requireAuth(tokens, adapters.revocations),
    hashIp: ipHasher(deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'ip-hash')),
    registerLimitPerHour: env.AUTH_REGISTER_LIMIT_PER_HOUR,
  };
}
