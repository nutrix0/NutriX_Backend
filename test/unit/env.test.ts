import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv } from '../../src/config/env.js';
import { testJwtPrivateKey } from '../helpers/auth-fixtures.js';

const required = {
  MONGODB_URI: 'mongodb+srv://user:s3cret-password@cluster.example.net/',
  REDIS_URL: 'redis://localhost:6379',
  JWT_PRIVATE_KEY: testJwtPrivateKey(),
  DATA_ENCRYPTION_MASTER_KEY: randomBytes(32).toString('base64'),
  SMTP_URL: 'smtp://localhost:1025',
};

/** The settings production insists on (see productionProblems in env.ts). */
const production = {
  ...required,
  NODE_ENV: 'production',
  TRUST_PROXY: '1',
  WEB_BASE_URL: 'https://nutrix.example',
  ADMIN_BASE_URL: 'https://admin.nutrix.example',
  EMAIL_FROM: 'NutriX <no-reply@nutrix.example>',
  DATA_ENCRYPTION_KEY_ID: 'prod-2027-01',
};

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv({ ...required });
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(4000);
    expect(env.MONGODB_DB_NAME).toBe('NutriX');
    expect(env.REDIS_KEY_PREFIX).toBe('nutrix');
    expect(env.CORS_ORIGINS).toEqual([]);
    expect(env.OPENAPI_ENABLED).toBe(true);
  });

  it('coerces numbers, booleans and comma lists', () => {
    const env = loadEnv({
      ...required,
      PORT: '8080',
      TRUST_PROXY: '2',
      LOG_PRETTY: 'true',
      CORS_ORIGINS: 'https://a.example, https://b.example ,',
    });
    expect(env.PORT).toBe(8080);
    expect(env.TRUST_PROXY).toBe(2);
    expect(env.LOG_PRETTY).toBe(true);
    expect(env.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
  });

  it('disables OpenAPI by default in production but allows opting in', () => {
    expect(loadEnv(production).OPENAPI_ENABLED).toBe(false);
    expect(loadEnv({ ...production, OPENAPI_ENABLED: '1' }).OPENAPI_ENABLED).toBe(true);
  });

  it('fails fast in production on development defaults, listing every problem', () => {
    const run = () =>
      loadEnv({
        ...required,
        NODE_ENV: 'production',
        CORS_ORIGINS: 'http://localhost:3000,*,https://nutrix.example',
        LOG_PRETTY: 'true',
        RAZORPAY_KEY_ID: 'rzp_live_abcdef123456',
        RAZORPAY_KEY_SECRET: 'not-a-real-secret',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: '/secrets/play.json',
      });
    expect(run).toThrow(EnvValidationError);
    let message = '';
    try {
      run();
    } catch (err) {
      message = (err as Error).message;
    }
    for (const key of [
      'CORS_ORIGINS: http://localhost:3000',
      'CORS_ORIGINS: *',
      'WEB_BASE_URL',
      'ADMIN_BASE_URL',
      'TRUST_PROXY',
      'EMAIL_FROM',
      'LOG_PRETTY',
      'RAZORPAY_WEBHOOK_SECRET',
      'PLAY_RTDN_AUDIENCE',
      'DATA_ENCRYPTION_KEY_ID',
    ]) {
      expect(message).toContain(key);
    }
    expect(message).not.toContain('https://nutrix.example is not');
    expect(message).not.toContain('not-a-real-secret');
  });

  it('accepts TRUST_PROXY=0 when set on purpose, and needs the revalidate secret with its URL', () => {
    expect(loadEnv({ ...production, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(0);
    expect(() =>
      loadEnv({ ...required, WEB_REVALIDATE_URL: 'https://nutrix.example/api/revalidate' }),
    ).toThrow(/WEB_REVALIDATE_SECRET/);
  });

  it('reports every problem without echoing secret values', () => {
    let error: unknown;
    try {
      loadEnv({ MONGODB_URI: 'postgres://user:s3cret-password@host/db', PORT: 'abc' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EnvValidationError);
    const message = (error as Error).message;
    expect(message).toContain('MONGODB_URI');
    expect(message).toContain('REDIS_URL');
    expect(message).toContain('PORT');
    expect(message).not.toContain('s3cret-password');
  });

  it('validates auth and email secrets without echoing them', () => {
    const shortKey = randomBytes(16).toString('base64');
    let error: unknown;
    try {
      loadEnv({ ...required, DATA_ENCRYPTION_MASTER_KEY: shortKey, SMTP_URL: 'http://mail' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EnvValidationError);
    const message = (error as Error).message;
    expect(message).toContain('DATA_ENCRYPTION_MASTER_KEY');
    expect(message).toContain('SMTP_URL');
    expect(message).not.toContain(shortKey);
  });

  it('parses Google client ids and auth defaults', () => {
    const env = loadEnv({
      ...required,
      GOOGLE_OAUTH_CLIENT_IDS: 'a.apps.googleusercontent.com,b.apps.googleusercontent.com',
    });
    expect(env.GOOGLE_OAUTH_CLIENT_IDS).toHaveLength(2);
    expect(env.ACCESS_TOKEN_TTL_SEC).toBe(900);
    expect(env.PASSWORD_HASH_MEMORY_KIB).toBe(19_456);
  });
});
