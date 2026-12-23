import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  entryHash,
  GENESIS_HASH,
  redact,
} from '../../src/modules/admin/audit.service.js';
import { maskEmail, maskName } from '../../src/modules/admin/admin-users.service.js';
import {
  addDays,
  istDay,
  istDayStart,
  monthlyPaise,
} from '../../src/modules/admin/analytics.service.js';

describe('audit redaction', () => {
  it('removes personal data and secrets at any depth, keeps the rest', () => {
    const out = redact({
      email: 'a@b.com',
      status: 'active',
      nested: { phone: '999', dob: '1990-01-01', displayName: 'Asha', role: 'admin' },
      list: [{ password: 'x', planId: 'premium_monthly' }],
      ipHash: 'abc',
      totpSecret: 's',
      recoveryCodes: ['a'],
      refundedPaise: 2900,
    }) as Record<string, unknown>;
    expect(out).toEqual({
      email: '[redacted]',
      status: 'active',
      nested: { phone: '[redacted]', dob: '[redacted]', displayName: '[redacted]', role: 'admin' },
      list: [{ password: '[redacted]', planId: 'premium_monthly' }],
      ipHash: '[redacted]',
      totpSecret: '[redacted]',
      recoveryCodes: '[redacted]',
      refundedPaise: 2900,
    });
  });

  it('caps long strings, deep nesting and big arrays', () => {
    expect((redact('x'.repeat(2_000)) as string).length).toBe(500);
    expect((redact(Array.from({ length: 80 }, (_, i) => i)) as number[]).length).toBe(50);
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 10; i++) deep = { d: deep };
    expect(JSON.stringify(redact(deep))).toContain('[truncated]');
  });
});

describe('audit hash chain', () => {
  const base = {
    seq: 1,
    at: new Date('2026-12-23T10:00:00Z'),
    actorId: new Types.ObjectId('64b7f0c2a1b2c3d4e5f60718'),
    actorRole: 'admin',
    action: 'user.suspended',
    targetType: 'user',
    targetId: '64b7f0c2a1b2c3d4e5f60719',
    reason: 'abuse report',
    requestId: 'req-1',
    ipHash: null,
    changes: { before: { status: 'active' }, after: { status: 'suspended' } },
    prevHash: GENESIS_HASH,
  };

  it('is canonical: key order never changes the hash', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    const reordered = {
      ...base,
      changes: { after: { status: 'suspended' }, before: { status: 'active' } },
    };
    expect(entryHash(reordered)).toBe(entryHash(base));
  });

  it('changes when any field or the previous hash changes', () => {
    const h = entryHash(base);
    expect(h).toMatch(/^[a-f0-9]{64}$/);
    expect(entryHash({ ...base, reason: 'other' })).not.toBe(h);
    expect(entryHash({ ...base, prevHash: 'f'.repeat(64) })).not.toBe(h);
    expect(entryHash({ ...base, at: new Date('2026-12-23T10:00:01Z') })).not.toBe(h);
  });
});

describe('masking', () => {
  it('masks emails and names', () => {
    expect(maskEmail('asha.verma@gmail.com')).toBe('as•••@g•••.com');
    expect(maskEmail('a@x.in')).toBe('a•••@x•••.in');
    expect(maskName('Asha Verma')).toBe('A••• V•••');
    expect(maskName(null)).toBeNull();
  });
});

describe('analytics calendar and money', () => {
  it('uses India time for days', () => {
    expect(istDay(new Date('2026-12-22T18:29:59Z'))).toBe('2026-12-22');
    expect(istDay(new Date('2026-12-22T18:30:00Z'))).toBe('2026-12-23');
    expect(istDayStart('2026-12-23').toISOString()).toBe('2026-12-22T18:30:00.000Z');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
  });

  it('counts yearly plans as a twelfth for MRR, in paise', () => {
    expect(monthlyPaise('premium_monthly')).toBe(2_900);
    expect(monthlyPaise('premium_yearly')).toBe(Math.round(24_900 / 12));
  });
});
