/**
 * Roles and their permissions. Guards check permissions, never role names, so roles can be
 * reshaped without touching route code. (Editable from the admin dashboard in Phase 10.)
 */
export const ROLES = [
  'user',
  'support',
  'content_manager',
  'analyst',
  'admin',
  'super_admin',
] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'users:read',
  'users:pii:read',
  'users:write',
  'roles:write',
  'subscriptions:read',
  'subscriptions:refund',
  'content:write',
  /** Approve and publish content drafts, retire and restore live content (four-eyes reviewer). */
  'content:publish',
  'ai:costs:read',
  'config:write',
  'support:tickets',
  'analytics:read',
  'audit:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  user: [],
  support: ['users:read', 'subscriptions:read', 'support:tickets'],
  content_manager: ['content:write'],
  analyst: ['analytics:read', 'ai:costs:read'],
  admin: [
    'users:read',
    'users:pii:read',
    'users:write',
    'subscriptions:read',
    'subscriptions:refund',
    'content:write',
    'content:publish',
    'ai:costs:read',
    'config:write',
    'support:tickets',
    'analytics:read',
    'audit:read',
  ],
  super_admin: PERMISSIONS,
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}
