import type { RequestHandler } from 'express';
import type { Store } from 'express-rate-limit';
import { createRateLimiter } from './rate-limit.js';

/** Creates a named rate limiter; each name gets its own counters in the shared store. */
export type LimiterFactory = (
  name: string,
  opts: { limit: number; windowMs: number },
) => RequestHandler;

export function limiterFactory(storeFor?: (name: string) => Store): LimiterFactory {
  return (name, opts) =>
    createRateLimiter({ ...opts, ...(storeFor ? { store: storeFor(name) } : {}) });
}
