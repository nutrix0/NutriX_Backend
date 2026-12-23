import type { RequestHandler } from 'express';
import cors from 'cors';
import helmet from 'helmet';

/** Security headers for a JSON API (no HTML is served, so the CSP denies everything). */
const PERMISSIONS_POLICY =
  'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()';

export function securityHeaders(): RequestHandler {
  const base = helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });
  return (req, res, next) => {
    // An API grants no browser features to anything it serves.
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    base(req, res, next);
  };
}

/**
 * CORS for browser clients (website, admin). Native apps don't use CORS.
 * Only origins in the allowlist get CORS headers; others get none, so the browser blocks them.
 */
export function corsPolicy(allowedOrigins: readonly string[]) {
  const allowlist = new Set(allowedOrigins);
  return cors({
    origin: (origin, callback) => {
      callback(null, origin !== undefined && allowlist.has(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'Idempotency-Key',
      'If-Match',
      'X-Request-Id',
      'Accept-Language',
    ],
    exposedHeaders: [
      'X-Request-Id',
      'ETag',
      'Retry-After',
      'Idempotent-Replayed',
      'AI-Quota-Reset',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
    ],
    maxAge: 600,
  });
}
