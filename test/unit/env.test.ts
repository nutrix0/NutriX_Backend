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
    expect(loadEnv({ ...required, NODE_ENV: 'production' }).OPENAPI_ENABLED).toBe(false);
    expect(
      loadEnv({ ...required, NODE_ENV: 'production', OPENAPI_ENABLED: '1' }).OPENAPI_ENABLED,
    ).toBe(true);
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
