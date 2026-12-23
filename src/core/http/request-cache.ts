/**
 * A per-request memo for reads that several services repeat while answering one request (the
 * dashboard asks for the user's profile, targets and safety context from four places).
 *
 * Only active for GET and HEAD: a request that writes may change what it read, so it always
 * loads fresh. Outside a request (workers, scripts, tests calling services directly) `memo`
 * simply calls the loader. Cached values are shared between callers, so they must be treated
 * as read-only (they are lean documents and view objects that nobody mutates).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';

const storage = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

export function requestCache(): RequestHandler {
  return (req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') storage.run(new Map(), next);
    else next();
  };
}

/** Returns the value loaded earlier in this request under `key`, or loads it now. */
export function memo<T>(key: string, load: () => Promise<T>): Promise<T> {
  const cache = storage.getStore();
  if (!cache) return load();
  const hit = cache.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const pending = load();
  cache.set(key, pending);
  // A failed load is not remembered: the next caller tries again and sees its own error.
  pending.catch(() => cache.delete(key));
  return pending;
}

/**
 * Runs `fn` with a fresh cache, as a GET request would: for a read-only phase of a request that
 * wrote earlier (badge evaluation after a sync), so it sees the new data but reads it once.
 */
export function withRequestCache<T>(fn: () => T): T {
  return storage.run(new Map(), fn);
}
