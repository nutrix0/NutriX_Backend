import type { Request, RequestHandler } from 'express';
import { hmacHex } from '../crypto/keys.js';
import { resolveLocale } from './locale.js';

/** Builds a keyed hash of the client IP: lets us spot patterns without storing raw IPs. */
export function ipHasher(key: Buffer) {
  return (req: Request): string | undefined => (req.ip ? hmacHex(key, req.ip) : undefined);
}

export function clientInfo(req: Request, hashIp: (req: Request) => string | undefined) {
  return {
    locale: resolveLocale(req),
    userAgent: req.get('user-agent')?.slice(0, 300),
    ipHash: hashIp(req),
  };
}

/** Responses with tokens or personal data must never be cached by browsers or proxies. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
