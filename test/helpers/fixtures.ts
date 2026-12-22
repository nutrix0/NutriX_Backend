import { pino } from 'pino';
import type { AppDependencies, AppEnv } from '../../src/app.js';
import { createApp } from '../../src/app.js';
import type { Logger } from '../../src/core/logger.js';
import type { SystemConfigModel } from '../../src/modules/system/system-config.model.js';
import { SystemConfigService } from '../../src/modules/system/system-config.service.js';

export const silentLogger: Logger = pino({ level: 'silent' });

export function testAppEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    APP_NAME: 'NutriX',
    APP_VERSION: 'test',
    TRUST_PROXY: 0,
    CORS_ORIGINS: ['https://app.nutrix.test'],
    BODY_LIMIT: '1kb',
    RATE_LIMIT_GLOBAL_PER_MIN: 1_000,
    OPENAPI_ENABLED: true,
    ...overrides,
  };
}

/** A stand-in for the Mongoose model that returns fixed documents (or fails). */
export function fakeConfigModel(
  docs: { key: string; value: unknown }[] | Error,
): SystemConfigModel {
  return {
    find: () => ({
      lean: () => (docs instanceof Error ? Promise.reject(docs) : Promise.resolve(docs)),
    }),
  } as unknown as SystemConfigModel;
}

export function buildTestApp(
  overrides: Partial<Omit<AppDependencies, 'env'>> & { env?: Partial<AppEnv> } = {},
) {
  const { env, ...rest } = overrides;
  return createApp({
    logger: silentLogger,
    readinessChecks: [],
    systemConfig: new SystemConfigService(fakeConfigModel([]), silentLogger),
    ...rest,
    env: testAppEnv(env),
  });
}
