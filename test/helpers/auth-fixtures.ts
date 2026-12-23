import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import type { Adapters, ServicesEnv } from '../../src/container.js';
import { JoseGoogleVerifier } from '../../src/modules/auth/google.js';
import type { LoginThrottle } from '../../src/modules/auth/login-throttle.js';
import type { RevocationList } from '../../src/modules/auth/revocation.js';
import type { EmailOutbox } from '../../src/modules/email/email.outbox.js';
import type { EmailMessage } from '../../src/modules/email/email.templates.js';
import { LEGAL_VERSIONS } from '../../src/modules/legal/legal-documents.js';
import { MemoryAiCounterStore } from '../support/ai.js';

export function testJwtPrivateKey(): string {
  const { privateKey } = generateKeyPairSync('ed25519');
  return Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString(
    'base64',
  );
}

export function testServicesEnv(overrides: Partial<ServicesEnv> = {}): ServicesEnv {
  return {
    JWT_PRIVATE_KEY: testJwtPrivateKey(),
    JWT_KEY_ID: 'test-k1',
    JWT_PREVIOUS_PUBLIC_KEYS: '[]',
    JWT_ISSUER: 'nutrix-api',
    JWT_AUDIENCE: 'nutrix-app',
    ACCESS_TOKEN_TTL_SEC: 900,
    REFRESH_TOKEN_TTL_DAYS: 30,
    REFRESH_TOKEN_ABSOLUTE_DAYS: 90,
    DATA_ENCRYPTION_MASTER_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY_ID: 'test-v1',
    // Cheap hashing keeps the suite fast; production uses the OWASP minimum or more.
    PASSWORD_HASH_MEMORY_KIB: 1_024,
    PASSWORD_HASH_TIME_COST: 1,
    GOOGLE_OAUTH_CLIENT_IDS: ['test-client.apps.googleusercontent.com'],
    AUTH_REGISTER_LIMIT_PER_HOUR: 1_000,
    REDIS_KEY_PREFIX: 'nutrix-test',
    // No key: AI is disabled unless a test passes a scripted provider.
    ANTHROPIC_API_KEY: undefined,
    AI_MODEL_DEFAULT: 'claude-haiku-5-5',
    AI_MODEL_ESCALATION: 'claude-sonnet-5-5',
    AI_DAILY_BUDGET_USD: 5,
    AI_TIMEOUT_MS: 60_000,
    AI_MAX_RETRIES: 0,
    // Tests never send real pushes: off here, and suites that check push inject a fake sender.
    PUSH_ENABLED: false,
    EXPO_ACCESS_TOKEN: undefined,
    WEB_BASE_URL: 'https://nutrix.test',
    // CMS suites inject a recording revalidator through adapters.
    WEB_REVALIDATE_URL: undefined,
    WEB_REVALIDATE_SECRET: undefined,
    ADMIN_BASE_URL: 'https://admin.nutrix.test',
    NODE_ENV: 'test',
    // Billing is off by default in tests; billing suites inject fakes through adapters.
    RAZORPAY_KEY_ID: undefined,
    RAZORPAY_KEY_SECRET: undefined,
    RAZORPAY_WEBHOOK_SECRET: undefined,
    GOOGLE_PLAY_PACKAGE_NAME: 'in.nutrix.app',
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: undefined,
    PLAY_RTDN_AUDIENCE: undefined,
    PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: undefined,
    ADS_ENABLED: true,
    ADMOB_ANDROID_BANNER_UNIT_ID: 'ca-app-pub-3940256099942544/9214589741',
    ADMOB_ANDROID_NATIVE_UNIT_ID: 'ca-app-pub-3940256099942544/2247696110',
    ADMOB_ANDROID_REWARDED_UNIT_ID: 'ca-app-pub-3940256099942544/5224354917',
    ADS_REWARDED_ENABLED: false,
    ...overrides,
  };
}

export class MemoryRevocationList implements RevocationList {
  readonly revoked = new Set<string>();
  revoke(ids: string[]) {
    for (const id of ids) this.revoked.add(id);
    return Promise.resolve();
  }
  isRevoked(id: string) {
    return Promise.resolve(this.revoked.has(id));
  }
}

export class MemoryLoginThrottle implements LoginThrottle {
  private readonly failures = new Map<string, number>();
  constructor(private readonly maxFailures = 5) {}
  lockedFor(key: string) {
    return Promise.resolve((this.failures.get(key) ?? 0) >= this.maxFailures ? 900 : 0);
  }
  recordFailure(key: string) {
    this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
    return Promise.resolve();
  }
  reset(key: string) {
    this.failures.delete(key);
    return Promise.resolve();
  }
}

export class CapturingOutbox implements EmailOutbox {
  readonly sent: EmailMessage[] = [];
  enqueue(message: EmailMessage) {
    this.sent.push(message);
    return Promise.resolve();
  }
  /** The 6-digit code in the most recent email of this template to this address. */
  lastCode(
    to: string,
    template: 'verify_email' | 'reset_password' | 'delete_account_code',
  ): string {
    const message = [...this.sent].reverse().find((m) => m.to === to && m.template === template);
    if (!message || !('code' in message.data)) throw new Error(`no ${template} email to ${to}`);
    return message.data.code;
  }
}

/** A stand-in for Google: signs ID tokens with a local RSA key that the verifier trusts. */
export async function fakeGoogle(clientId = 'test-client.apps.googleusercontent.com') {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'g1', alg: 'RS256', use: 'sig' };
  const verifier = new JoseGoogleVerifier([clientId], createLocalJWKSet({ keys: [jwk] }));
  const sign = (claims: { sub: string; email: string; email_verified?: boolean; aud?: string }) =>
    new SignJWT({ email: claims.email, email_verified: claims.email_verified ?? true })
      .setProtectedHeader({ alg: 'RS256', kid: 'g1' })
      .setSubject(claims.sub)
      .setIssuer('https://accounts.google.com')
      .setAudience(claims.aud ?? clientId)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  return { verifier, sign };
}

export function testAdapters(overrides: Partial<Adapters> = {}): Adapters {
  const revocations = new MemoryRevocationList();
  const throttle = new MemoryLoginThrottle();
  const outbox = new CapturingOutbox();
  return { revocations, throttle, outbox, aiCounters: new MemoryAiCounterStore(), ...overrides };
}

export const CURRENT_CONSENTS = {
  termsVersion: LEGAL_VERSIONS.terms,
  privacyNoticeVersion: LEGAL_VERSIONS['privacy-notice'],
};

export const ADULT_DOB = '1995-08-15';
