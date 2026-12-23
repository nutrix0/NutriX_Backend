import { requestCache } from './core/http/request-cache.js';
import express, { type Express, type RequestHandler } from 'express';
import type { Store } from 'express-rate-limit';
import swaggerUi from 'swagger-ui-express';
import type { Env } from './config/env.js';
import type { Services } from './container.js';
import type { Logger } from './core/logger.js';
import {
  errorHandler,
  notFoundHandler,
  type ErrorReporter,
} from './core/middleware/error-handler.js';
import { httpLogger } from './core/middleware/http-logger.js';
import { limiterFactory } from './core/middleware/limiter-factory.js';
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
  /** Application services (auth, profile, ...). Omitted only in tests of the platform layer. */
  services?: Services;
  /** Returns a Redis store per limiter name in production; omitted in tests (in-memory). */
  rateLimitStore?: (name: string) => Store;
  errorReporter?: ErrorReporter;
}

const SWAGGER_OPTIONS = {
  customSiteTitle: 'NutriX API',
  swaggerOptions: { url: '/v1/openapi.json', persistAuthorization: true, tryItOutEnabled: true },
};

/** Swagger UI needs more than the API's `default-src 'none'` policy; only for /docs. */
const swaggerCsp: RequestHandler = (_req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  );
  next();
};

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
      ...(deps.rateLimitStore ? { store: deps.rateLimitStore('global') } : {}),
    }),
  );
  app.use(
    express.json({
      limit: env.BODY_LIMIT,
      strict: true,
      // Webhook signatures are computed over the exact bytes received.
      verify: (req, _res, buf) => {
        if (req.url?.startsWith('/v1/webhooks/')) {
          (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
      },
    }),
  );

  if (env.OPENAPI_ENABLED) {
    app.use('/docs', swaggerCsp, swaggerUi.serve, swaggerUi.setup(undefined, SWAGGER_OPTIONS));
  }

  // Lets services share reads within one GET (see request-cache.ts).
  app.use(requestCache());
  app.use(
    '/v1',
    buildV1Router({
      systemConfig: deps.systemConfig,
      services: deps.services,
      limiter: limiterFactory(deps.rateLimitStore),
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
