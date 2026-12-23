import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { SystemConfigService } from '../../src/modules/system/system-config.service.js';
import { buildTestApp, fakeConfigModel, silentLogger } from '../helpers/fixtures.js';

const PROBLEM = /application\/problem\+json/;

describe('health probes', () => {
  it('GET /healthz reports liveness', async () => {
    const res = await request(buildTestApp()).get('/healthz').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'nutrix-api', version: 'test' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /readyz is 200 when required checks pass and reports optional failures', async () => {
    const app = buildTestApp({
      readinessChecks: [
        { name: 'mongo', required: true, check: () => Promise.resolve(undefined) },
        { name: 'worker', required: false, check: () => Promise.reject(new Error('no heartbeat')) },
      ],
    });
    const res = await request(app).get('/readyz').expect(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.checks.worker.status).toBe('down');
  });

  it('GET /readyz is 503 when a required check fails', async () => {
    const app = buildTestApp({
      readinessChecks: [
        { name: 'mongo', required: true, check: () => Promise.reject(new Error('down')) },
      ],
    });
    const res = await request(app).get('/readyz').expect(503);
    expect(res.body).toMatchObject({ status: 'not_ready', checks: { mongo: { status: 'down' } } });
  });
});

describe('errors', () => {
  it('returns problem+json with the request id for unknown routes', async () => {
    const res = await request(buildTestApp()).get('/v1/does-not-exist').expect(404);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body).toMatchObject({
      code: 'ROUTE_NOT_FOUND',
      status: 404,
      instance: '/v1/does-not-exist',
      requestId: res.headers['x-request-id'],
    });
  });

  it('rejects malformed JSON', async () => {
    const res = await request(buildTestApp())
      .post('/v1/anything')
      .set('Content-Type', 'application/json')
      .send('{"broken": ')
      .expect(400);
    expect(res.body.code).toBe('MALFORMED_JSON');
  });

  it('rejects bodies over the size limit', async () => {
    const res = await request(buildTestApp({ env: { BODY_LIMIT: '1kb' } }))
      .post('/v1/anything')
      .send({ blob: 'x'.repeat(2_000) })
      .expect(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('request id', () => {
  it('echoes a safe caller-provided id', async () => {
    const res = await request(buildTestApp())
      .get('/healthz')
      .set('X-Request-Id', 'client-req-0001');
    expect(res.headers['x-request-id']).toBe('client-req-0001');
  });

  it('replaces an unsafe id', async () => {
    const res = await request(buildTestApp()).get('/healthz').set('X-Request-Id', 'bad id!');
    expect(res.headers['x-request-id']).toMatch(/^[0-9A-Z]{26}$/);
  });
});

describe('security headers and CORS', () => {
  it('sets hardening headers and hides the framework', async () => {
    const res = await request(buildTestApp()).get('/healthz');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-site');
    expect(res.headers['permissions-policy']).toContain('camera=()');
  });

  it('allows listed origins', async () => {
    const res = await request(buildTestApp())
      .get('/healthz')
      .set('Origin', 'https://app.nutrix.test');
    expect(res.headers['access-control-allow-origin']).toBe('https://app.nutrix.test');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('sends no CORS headers to other origins', async () => {
    const res = await request(buildTestApp()).get('/healthz').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('rate limiting', () => {
  it('returns 429 problem with Retry-After once the limit is hit, but never limits probes', async () => {
    const app = buildTestApp({ env: { RATE_LIMIT_GLOBAL_PER_MIN: 2 } });
    await request(app).get('/v1/config/app').expect(200);
    const second = await request(app).get('/v1/config/app').expect(200);
    expect(second.headers['ratelimit-remaining']).toBe('0');

    const limited = await request(app).get('/v1/config/app').expect(429);
    expect(limited.headers['content-type']).toMatch(PROBLEM);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    await request(app).get('/healthz').expect(200);
  });
});

describe('GET /v1/config/app', () => {
  it('serves defaults when nothing is stored', async () => {
    const res = await request(buildTestApp()).get('/v1/config/app').expect(200);
    expect(res.body).toEqual({
      android: { minVersion: '1.0.0', latestVersion: '1.0.0' },
      maintenance: { enabled: false, message: null },
      features: {},
    });
    expect(res.headers.vary).toContain('Accept-Language');
  });

  it('localizes the maintenance message', async () => {
    const systemConfig = new SystemConfigService(
      fakeConfigModel([
        { key: 'app.android.minVersion', value: '1.2.0' },
        {
          key: 'app.maintenance',
          value: { enabled: true, message: { en: 'Back soon', hi: 'जल्द वापस आएंगे' } },
        },
      ]),
      silentLogger,
    );
    const app = buildTestApp({ systemConfig });

    const hi = await request(app)
      .get('/v1/config/app')
      .set('Accept-Language', 'hi-IN,hi;q=0.9')
      .expect(200);
    expect(hi.body.maintenance).toEqual({ enabled: true, message: 'जल्द वापस आएंगे' });
    expect(hi.body.android.minVersion).toBe('1.2.0');

    const en = await request(app).get('/v1/config/app').set('Accept-Language', 'en-IN').expect(200);
    expect(en.body.maintenance.message).toBe('Back soon');
  });

  it('falls back to defaults for invalid stored values', async () => {
    const systemConfig = new SystemConfigService(
      fakeConfigModel([{ key: 'app.android.minVersion', value: 'latest' }]),
      silentLogger,
    );
    const res = await request(buildTestApp({ systemConfig })).get('/v1/config/app').expect(200);
    expect(res.body.android.minVersion).toBe('1.0.0');
  });

  it('returns 503 when the database is unreachable and nothing is cached', async () => {
    const systemConfig = new SystemConfigService(fakeConfigModel(new Error('down')), silentLogger);
    const res = await request(buildTestApp({ systemConfig })).get('/v1/config/app').expect(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('GET /v1/openapi.json', () => {
  it('serves an OpenAPI 3.1 document covering the registered routes', async () => {
    const res = await request(buildTestApp()).get('/v1/openapi.json').expect(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(Object.keys(res.body.paths as object)).toEqual(
      expect.arrayContaining(['/healthz', '/readyz', '/v1/config/app']),
    );
    expect(res.body.components.schemas.Problem).toBeDefined();
  });

  it('is not served when disabled', async () => {
    await request(buildTestApp({ env: { OPENAPI_ENABLED: false } }))
      .get('/v1/openapi.json')
      .expect(404);
  });
});
