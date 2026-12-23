/**
 * Creates (or promotes) a staff account with a random temporary password, printed once.
 * At first sign-in the person must set a new password and enrol an authenticator app.
 *   npm run admin:create -- --email someone@example.com --role super_admin [--dob 1990-01-31]
 *   (--dob is needed only when the account doesn't exist yet; --out FILE writes the password
 *    to a file with mode 600 instead of printing it.)
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { EmailSchema, DateOnly } from '../src/modules/auth/auth.schemas.js';
import { STAFF_ROLES } from '../src/modules/admin/staff.service.js';
import { withServices } from './admin-runtime.js';

/* eslint-disable no-console */
const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    role: { type: 'string', default: 'super_admin' },
    dob: { type: 'string' },
    out: { type: 'string' },
  },
});
const parsed = z
  .object({
    email: EmailSchema,
    role: z.enum(STAFF_ROLES),
    dob: DateOnly.optional(),
    out: z.string().optional(),
  })
  .safeParse(values);
if (!parsed.success) {
  console.error(
    `✗ ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
  );
  console.error('  usage: npm run admin:create -- --email X --role super_admin [--dob YYYY-MM-DD]');
  process.exit(1);
}
const { email, role, dob, out } = parsed.data;

const result = await withServices('nutrix-admin-create', async (s) => {
  const r = await s.admin.staff.createOrPromote(email, role, dob);
  await s.admin.audit.record({
    actorId: null,
    actorRole: 'system',
    action: r.created ? 'staff.bootstrap_created' : 'staff.bootstrap_promoted',
    targetType: 'user',
    targetId: r.userId,
    reason: 'npm run admin:create',
    after: { role },
  });
  return r;
});

console.log(
  `✓ ${result.created ? 'Created' : 'Updated'} ${email} as ${role} (id ${result.userId}).`,
);
if (out) {
  writeFileSync(
    out,
    `${JSON.stringify({ email, role, temporaryPassword: result.temporaryPassword }, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(`  Temporary password written to ${out} (mode 600).`);
} else {
  console.log(`  Temporary password (shown once): ${result.temporaryPassword}`);
}
console.log('  At first sign-in: set a new password, then enrol an authenticator app.');
