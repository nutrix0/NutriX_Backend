import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { memo, requestCache, withRequestCache } from '../../src/core/http/request-cache.js';

function counter() {
  let n = 0;
  return {
    load: () => Promise.resolve(++n),
    get calls() {
      return n;
    },
  };
}

describe('request cache', () => {
  it('loads every time outside a request', async () => {
    const c = counter();
    await memo('k', c.load);
    await memo('k', c.load);
    expect(c.calls).toBe(2);
  });

  it('shares one load per key within a cached scope, across concurrent callers', async () => {
    const c = counter();
    const results = await withRequestCache(() =>
      Promise.all([memo('k', c.load), memo('k', c.load), memo('other', c.load)]),
    );
    expect(results).toEqual([1, 1, 2]);
    expect(c.calls).toBe(2);
  });

  it('does not remember failures', async () => {
    let attempt = 0;
    const flaky = () => (++attempt === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(7));
    await withRequestCache(async () => {
      await expect(memo('k', flaky)).rejects.toThrow('boom');
      await expect(memo('k', flaky)).resolves.toBe(7);
    });
  });

  it('is active for GET only, and never shared between requests', async () => {
    const c = counter();
    const app = express();
    app.use(requestCache());
    app.all('/x', async (_req, res) => {
      const a = await memo('k', c.load);
      const b = await memo('k', c.load);
      res.json({ a, b });
    });
    expect((await request(app).get('/x')).body).toEqual({ a: 1, b: 1 });
    expect((await request(app).get('/x')).body).toEqual({ a: 2, b: 2 });
    expect((await request(app).post('/x')).body).toEqual({ a: 3, b: 4 });
  });
});
