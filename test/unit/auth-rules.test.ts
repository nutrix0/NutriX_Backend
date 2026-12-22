import { describe, expect, it } from 'vitest';
import { ageOn } from '../../src/modules/auth/auth.service.js';
import { PasswordHasher, PasswordSchema } from '../../src/modules/auth/password.js';
import { renderEmail } from '../../src/modules/email/email.templates.js';
import { crossStepIssues } from '../../src/modules/profile/onboarding.steps.js';
import { hasPermission } from '../../src/modules/users/roles.js';

describe('ageOn', () => {
  const dob = new Date('2008-06-15T00:00:00Z');
  it.each([
    ['day before 18th birthday', '2026-06-14', 17],
    ['18th birthday', '2026-06-15', 18],
    ['later that year', '2026-12-31', 18],
  ])('%s', (_label, on, age) => {
    expect(ageOn(dob, new Date(`${on}T12:00:00Z`))).toBe(age);
  });
});

describe('PasswordSchema', () => {
  it.each(['short', 'password123', 'aaaaaaaaaa', 'x'.repeat(129)])('rejects %s', (pw) => {
    expect(PasswordSchema.safeParse(pw).success).toBe(false);
  });
  it('accepts a long passphrase without composition rules', () => {
    expect(PasswordSchema.safeParse('masala chai at dawn').success).toBe(true);
  });
});

describe('PasswordHasher', () => {
  const hasher = new PasswordHasher({ memoryCostKiB: 1024, timeCost: 1 });
  it('hashes with argon2id and verifies', async () => {
    const hash = await hasher.hash('masala chai at dawn');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=1024,t=1,p=1\$/);
    expect(await hasher.verify(hash, 'masala chai at dawn')).toBe(true);
    expect(await hasher.verify(hash, 'masala chai at dusk')).toBe(false);
    expect(await hasher.verify('not-a-hash', 'x')).toBe(false);
    expect(await hasher.verifyDummy('anything')).toBe(false);
  });
});

describe('email templates', () => {
  it('renders the code in text and HTML, in English and Hindi', () => {
    const en = renderEmail({
      template: 'verify_email',
      to: 'a@b.c',
      locale: 'en',
      data: { code: '123456', ttlMinutes: 15 },
    });
    expect(en.subject).toContain('verification code');
    expect(en.text).toContain('123456');
    expect(en.html).toContain('123456');
    const hi = renderEmail({
      template: 'reset_password',
      to: 'a@b.c',
      locale: 'hi',
      data: { code: '654321', ttlMinutes: 15 },
    });
    expect(hi.subject).toContain('पासवर्ड');
  });
});

describe('crossStepIssues', () => {
  it('requires the target weight to match the goal direction', () => {
    expect(
      crossStepIssues({
        body: { heightCm: 170, currentWeightKg: 70 },
        goal: { goal: 'weight_gain', targetWeightKg: 65 },
      }),
    ).toHaveLength(1);
    expect(
      crossStepIssues({
        body: { heightCm: 170, currentWeightKg: 70 },
        goal: { goal: 'weight_gain', targetWeightKg: 75 },
      }),
    ).toEqual([]);
    expect(crossStepIssues({ goal: { goal: 'fat_loss', targetWeightKg: 90 } })).toEqual([]);
  });
});

describe('permissions', () => {
  it('grants by role', () => {
    expect(hasPermission('user', 'users:read')).toBe(false);
    expect(hasPermission('support', 'users:read')).toBe(true);
    expect(hasPermission('support', 'users:pii:read')).toBe(false);
    expect(hasPermission('super_admin', 'roles:write')).toBe(true);
    expect(hasPermission('admin', 'roles:write')).toBe(false);
  });
});
