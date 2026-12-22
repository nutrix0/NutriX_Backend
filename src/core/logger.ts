import {
  pino,
  stdTimeFunctions,
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from 'pino';
import type { Env } from '../config/env.js';

export type { Logger } from 'pino';

/**
 * Paths removed from every log line. Personal and health data must never reach logs;
 * add new sensitive field names here when a module introduces them.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.idToken',
  '*.otp',
  '*.email',
  '*.phone',
  '*.dob',
  '*.secret',
  '*.uri',
  '*.MONGODB_URI',
  '*.REDIS_URL',
  '*.SMTP_URL',
  '*.JWT_PRIVATE_KEY',
  '*.DATA_ENCRYPTION_MASTER_KEY',
  '*.newPassword',
  '*.answers',
];

export type LoggerEnv = Pick<Env, 'LOG_LEVEL' | 'LOG_PRETTY' | 'NODE_ENV' | 'APP_VERSION'>;

/** `destination` is for tests; by default logs go to stdout as JSON. */
export function createLogger(
  env: LoggerEnv,
  service: string,
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level: env.LOG_LEVEL,
    base: { service, env: env.NODE_ENV, version: env.APP_VERSION },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  };
  if (env.LOG_PRETTY && !destination) {
    options.transport = { target: 'pino-pretty', options: { colorize: true, translateTime: true } };
  }
  return destination ? pino(options, destination) : pino(options);
}
