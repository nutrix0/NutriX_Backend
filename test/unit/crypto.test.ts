import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, LocalKeyWrapper } from '../../src/core/crypto/envelope.js';
import { deriveKey, hmacHex } from '../../src/core/crypto/keys.js';

describe('envelope encryption', () => {
  const key = randomBytes(32);

  it('round-trips and uses a fresh nonce each time', () => {
    const a = encrypt(key, Buffer.from('secret'), 'u1:field');
    const b = encrypt(key, Buffer.from('secret'), 'u1:field');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^v1\./);
    expect(decrypt(key, a, 'u1:field').toString()).toBe('secret');
  });

  it('refuses ciphertext moved to another user or field', () => {
    const payload = encrypt(key, Buffer.from('secret'), 'u1:field');
    expect(() => decrypt(key, payload, 'u2:field')).toThrow();
  });

  it('detects tampering', () => {
    const [v, nonce, ct, tag] = encrypt(key, Buffer.from('secret'), 'aad').split('.');
    const flipped = Buffer.from(ct!, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(() =>
      decrypt(key, [v, nonce, flipped.toString('base64url'), tag].join('.'), 'aad'),
    ).toThrow();
    expect(() => decrypt(key, 'v2.a.b.c', 'aad')).toThrow(/unsupported/);
  });

  it('wraps data keys and rejects an unknown master key id', async () => {
    const wrapper = new LocalKeyWrapper(randomBytes(32).toString('base64'), 'm1');
    const dek = randomBytes(32);
    const wrapped = await wrapper.wrap(dek, 'user-1');
    expect(await wrapper.unwrap(wrapped, 'm1', 'user-1')).toEqual(dek);
    await expect(wrapper.unwrap(wrapped, 'm0', 'user-1')).rejects.toThrow(/unknown master key/);
    await expect(wrapper.unwrap(wrapped, 'm1', 'user-2')).rejects.toThrow();
  });

  it('derives different keys per purpose', () => {
    const master = randomBytes(32).toString('base64');
    expect(deriveKey(master, 'a')).not.toEqual(deriveKey(master, 'b'));
    expect(hmacHex(deriveKey(master, 'a'), 'x')).toHaveLength(64);
  });
});
