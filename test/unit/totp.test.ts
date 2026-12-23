import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  hashRecoveryCode,
  hotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
  stepAt,
  totp,
  verifyTotp,
} from '../../src/modules/admin/totp.js';

// RFC 4226 Appendix D and RFC 6238 Appendix B test vectors.
const SECRET_SHA1 = Buffer.from('12345678901234567890', 'ascii');
const SECRET_SHA256 = Buffer.from('12345678901234567890123456789012', 'ascii');
const SECRET_SHA512 = Buffer.from(
  '1234567890123456789012345678901234567890123456789012345678901234',
  'ascii',
);

describe('HOTP (RFC 4226)', () => {
  it('matches every Appendix D value', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ];
    expected.forEach((code, counter) => {
      expect(hotp(SECRET_SHA1, counter)).toBe(code);
    });
  });
});

describe('TOTP (RFC 6238)', () => {
  const vectors: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  it.each(vectors)('at %i s', (seconds, sha1, sha256, sha512) => {
    const at = new Date(seconds * 1000);
    expect(totp(SECRET_SHA1, at, 8, 'sha1')).toBe(sha1);
    expect(totp(SECRET_SHA256, at, 8, 'sha256')).toBe(sha256);
    expect(totp(SECRET_SHA512, at, 8, 'sha512')).toBe(sha512);
  });

  it('accepts the current step and one either side, returning the step', () => {
    const at = new Date(1_700_000_000_000);
    const step = stepAt(at);
    for (const delta of [-1, 0, 1]) {
      const code = hotp(SECRET_SHA1, step + delta);
      expect(verifyTotp(SECRET_SHA1, code, at)).toBe(step + delta);
    }
    expect(verifyTotp(SECRET_SHA1, hotp(SECRET_SHA1, step + 2), at)).toBeNull();
    expect(verifyTotp(SECRET_SHA1, hotp(SECRET_SHA1, step - 2), at)).toBeNull();
    expect(verifyTotp(SECRET_SHA1, '12345', at)).toBeNull();
    expect(verifyTotp(SECRET_SHA1, 'abcdef', at)).toBeNull();
  });
});

describe('secrets, URIs and recovery codes', () => {
  it('round-trips base32 (RFC 4648 vectors)', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb-oi======').toString()).toBe('foobar');
    const secret = newTotpSecret();
    expect(secret).toHaveLength(20);
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
  });

  it('builds an otpauth URI authenticator apps understand', () => {
    const uri = new URL(otpauthUri(SECRET_SHA1, 'ops@example.com'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toBe('/NutriX Admin:ops@example.com');
    expect(uri.searchParams.get('secret')).toBe(base32Encode(SECRET_SHA1));
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
  });

  it('makes 10 distinct recovery codes, hashed with a pepper, format-insensitive', () => {
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
    const pepper = Buffer.alloc(32, 7);
    const h = hashRecoveryCode(codes[0]!, pepper);
    expect(h).toMatch(/^[a-f0-9]{64}$/);
    expect(hashRecoveryCode(codes[0]!.toUpperCase().replace(/-/g, ' '), pepper)).toBe(h);
    expect(hashRecoveryCode(codes[0]!, Buffer.alloc(32, 8))).not.toBe(h);
  });
});
