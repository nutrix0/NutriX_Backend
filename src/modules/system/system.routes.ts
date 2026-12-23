import { Router } from 'express';
import { z } from 'zod';
import { localize, resolveLocale } from '../../core/http/locale.js';
import { problemResponse, type ApiRegistry } from '../../core/openapi/registry.js';
import { runReadiness, type ReadinessCheck } from './readiness.js';
import type { SystemConfigService } from './system-config.service.js';

const HealthResponse = z
  .object({
    status: z.literal('ok'),
    service: z.string(),
    version: z.string(),
    uptimeSec: z.number().int(),
  })
  .meta({ id: 'Health' });

const ReadinessResponse = z
  .object({
    status: z.enum(['ready', 'not_ready']),
    checks: z.record(
      z.string(),
      z.object({
        status: z.enum(['up', 'down']),
        required: z.boolean(),
        latencyMs: z.number().int(),
        details: z.record(z.string(), z.unknown()).optional(),
        error: z.string().optional(),
      }),
    ),
  })
  .meta({ id: 'Readiness' });

export const AppConfigResponse = z
  .object({
    android: z.object({
      minVersion: z.string().describe('Builds below this must update before use'),
      latestVersion: z.string().describe('Builds below this may show an optional update prompt'),
    }),
    maintenance: z.object({
      enabled: z.boolean(),
      message: z.string().nullable().describe('Localized via Accept-Language (en, hi)'),
    }),
    features: z
      .record(z.string(), z.boolean())
      .describe('Feature flags set by staff; unknown flags are off'),
  })
  .meta({ id: 'AppConfig' });

export type AppConfigResponse = z.infer<typeof AppConfigResponse>;

/** Liveness and readiness probes. Mounted before rate limiting and body parsing. */
export function healthRouter(deps: { service: string; version: string; checks: ReadinessCheck[] }) {
  const router = Router();
  const startedAt = Date.now();

  router.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      status: 'ok',
      service: deps.service,
      version: deps.version,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    } satisfies z.infer<typeof HealthResponse>);
  });

  router.get('/readyz', async (_req, res) => {
    const report = await runReadiness(deps.checks);
    res
      .status(report.ready ? 200 : 503)
      .set('Cache-Control', 'no-store')
      .json({ status: report.ready ? 'ready' : 'not_ready', checks: report.checks });
  });

  return router;
}

/** Public runtime config for clients (force update, maintenance banner). Mounted under /v1. */
export function configRouter(systemConfig: SystemConfigService) {
  const router = Router();
  router.get('/config/app', async (req, res) => {
    const config = await systemConfig.getAppConfig();
    const locale = resolveLocale(req);
    const body: AppConfigResponse = {
      android: config.android,
      maintenance: {
        enabled: config.maintenance.enabled,
        message: config.maintenance.message ? localize(config.maintenance.message, locale) : null,
      },
      features: config.features,
    };
    res.set('Cache-Control', 'public, max-age=30').set('Vary', 'Accept-Language').json(body);
  });
  return router;
}

export function registerSystemOpenApi(registry: ApiRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/healthz',
    tags: ['System'],
    summary: 'Liveness probe',
    responses: {
      200: {
        description: 'Process is running',
        content: { 'application/json': { schema: HealthResponse } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/readyz',
    tags: ['System'],
    summary: 'Readiness probe (MongoDB, Redis; worker heartbeat is informational)',
    responses: {
      200: {
        description: 'Ready to serve traffic',
        content: { 'application/json': { schema: ReadinessResponse } },
      },
      503: {
        description: 'A required dependency is down',
        content: { 'application/json': { schema: ReadinessResponse } },
      },
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/config/app',
    tags: ['System'],
    summary: 'Public client configuration: minimum app version and maintenance status',
    request: {
      headers: z.object({ 'accept-language': z.string().optional().describe('en or hi') }),
    },
    responses: {
      200: {
        description: 'Current configuration',
        content: { 'application/json': { schema: AppConfigResponse } },
      },
      429: problemResponse('Rate limited'),
      503: problemResponse('Configuration temporarily unavailable'),
    },
  });
}
