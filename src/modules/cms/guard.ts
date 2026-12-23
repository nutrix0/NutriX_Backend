import type { RequestHandler } from 'express';
import { noStore } from '../../core/http/context.js';
import { requirePermission, type AuthGuard } from '../auth/auth.middleware.js';
import type { Permission } from '../users/roles.js';

/**
 * Middleware for staff routes: no caching, a signed-in staff session, and the permission.
 * One place to tighten (e.g. require an MFA-verified admin session) for every CMS route.
 */
export type AdminGuard = (permission: Permission) => RequestHandler[];

export const adminGuardFrom =
  (requireAuth: AuthGuard, extra: RequestHandler[] = []): AdminGuard =>
  (permission) => [noStore, requireAuth, ...extra, requirePermission(permission)];
