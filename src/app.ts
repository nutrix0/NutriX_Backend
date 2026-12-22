import express, { type Express } from 'express';
import type { Store } from 'express-rate-limit';
import type { Env } from './config/env.js';
import type { Logger } from './core/logger.js';
import {
  errorHandler,
  notFoundHandler,
  type ErrorReporter,
} from './core/middleware/error-handler.js';
import { httpLogger } from './core/middleware/http-logger.js';
import { createRateLimiter } from './core/middleware/rate-limit.js';
import { corsPolicy, securityHeaders } from './core/middleware/security.js';
import type { ReadinessCheck } from './modules/system/readiness.js';
import type { SystemConfigService } from './modules/system/system-config.service.js';
import { healthRouter } from './modules/system/system.routes.js';
import { buildV1Router } from './routes.js';

export const SERVICE_NAME = 'nutrix-api';

export type AppEnv = Pick<
  Env,
  | 'APP_NAME'
  | 'APP_VERSION'
  | 'TRUST_PROXY'
  | 'CORS_ORIGINS'
  | 'BODY_LIMIT'
  | 'RATE_LIMIT_GLOBAL_PER_MIN'
  | 'OPENAPI_ENABLED'
>;

export interface AppDependencies {
  env: AppEnv;
  logger: Logger;
  readinessChecks: ReadinessCheck[];
  systemConfig: SystemConfigService;
  /** Redis store in production; omitted in unit tests (in-memory). */
  rateLimitStore?: Store;
  errorReporter?: ErrorReporter;
}

/** Builds the Express app without opening sockets or connecting to anything. */
export function createApp(deps: AppDependencies): Express {
  const { env, logger } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.set('etag', 'strong');

  app.use(httpLogger(logger));
  app.use(securityHeaders());
  app.use(corsPolicy(env.CORS_ORIGINS));

  // Probes come before rate limiting so load balancers are never throttled.
  app.use(
    healthRouter({ service: SERVICE_NAME, version: env.APP_VERSION, checks: deps.readinessChecks }),
  );

  app.use(
    createRateLimiter({
      limit: env.RATE_LIMIT_GLOBAL_PER_MIN,
      windowMs: 60_000,
      ...(deps.rateLimitStore ? { store: deps.rateLimitStore } : {}),
    }),
  );
  app.use(express.json({ limit: env.BODY_LIMIT, strict: true }));

  app.use(
    '/v1',
    buildV1Router({
      systemConfig: deps.systemConfig,
      openApi: {
        enabled: env.OPENAPI_ENABLED,
        title: `${env.APP_NAME} API`,
        version: env.APP_VERSION,
      },
    }),
  );

  app.use(notFoundHandler());
  app.use(errorHandler(logger, deps.errorReporter));
  return app;
}
