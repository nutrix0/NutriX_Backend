import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv } from '../../src/config/env.js';

const required = {
  MONGODB_URI: 'mongodb+srv://user:s3cret-password@cluster.example.net/',
  REDIS_URL: 'redis://localhost:6379',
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
});
