/**
 * What the API does when Redis can't answer (see docs/resilience.md): ordinary limits and the
 * revocation check fail open, credential limits and the login lockout fail closed with 503,
 * and nothing throws a 500 or waits.
 */
import express from 'express';
import type { Redis } from 'ioredis';
import type { Store } from 'express-rate-limit';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/http/errors.js';
import { errorHandler } from '../../src/core/middleware/error-handler.js';
import {
  createRateLimiter,
  FAIL_CLOSED_LIMITERS,
  FailSafeStore,
} from '../../src/core/middleware/rate-limit.js';
import { RedisLoginThrottle } from '../../src/modules/auth/login-throttle.js';
import { RedisRevocationList } from '../../src/modules/auth/revocation.js';
import { silentLogger } from '../helpers/fixtures.js';

const down = () => Promise.reject(new Error('Connection is closed.'));
/** A Redis client whose every command fails, as ioredis does once its retries run out. */
const deadRedis = new Proxy(
  {},
  {
    get: (_t, prop) =>
      prop === 'pipeline' || prop === 'multi'
        ? () => new Proxy({}, { get: (_x, p) => (p === 'exec' ? down : () => undefined) })
        : down,
  },
) as unknown as Redis;

const brokenStore: Store = {
  increment: down,
  decrement: down,
  resetKey: down,
};

function appWith(name: string) {
  const app = express();
  app.use(
    createRateLimiter({
      limit: 5,
      windowMs: 60_000,
      store: new FailSafeStore(brokenStore, {
        name,
        failClosed: FAIL_CLOSED_LIMITERS.has(name),
        logger: silentLogger,
      }),
    }),
  );
  app.get('/x', (_req, res) => res.json({ ok: true }));
  app.use(errorHandler(silentLogger));
  return app;
}

describe('rate limits with the store down', () => {
  it('let ordinary traffic through', async () => {
    for (const name of ['global', 'nutrition-sync', 'auth-refresh']) {
      const res = await request(appWith(name)).get('/x');
      expect(res.status, name).toBe(200);
    }
  });

  it('refuse credential and email endpoints with a quick 503', async () => {
    for (const name of ['auth-login', 'auth-register', 'auth-codes', 'admin-login', 'admin-mfa']) {
      const started = Date.now();
      const res = await request(appWith(name)).get('/x');
      expect(res.status, name).toBe(503);
      expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

describe('auth state with Redis down', () => {
  it('treats sessions as not revoked, and logout still completes', async () => {
    const list = new RedisRevocationList(deadRedis, 'p', silentLogger);
    await expect(list.isRevoked('s1')).resolves.toBe(false);
    await expect(list.revoke(['s1'], 900)).resolves.toBeUndefined();
  });

  it('refuses sign-in with 503 rather than allowing unlimited guesses', async () => {
    const throttle = new RedisLoginThrottle(deadRedis, 'p', silentLogger);
    const err = await throttle.lockedFor('acct').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(503);
    // Bookkeeping after the password check never fails the request.
    await expect(throttle.recordFailure('acct')).resolves.toBeUndefined();
    await expect(throttle.reset('acct')).resolves.toBeUndefined();
  });
});
