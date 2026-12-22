import { createHmac, hkdfSync } from 'node:crypto';

/**
 * Derives independent purpose-specific keys from the master key (HKDF-SHA256), so one secret
 * in the environment can back several uses without reusing the same key material.
 */
export function deriveKey(masterKeyBase64: string, purpose: string, length = 32): Buffer {
  const master = Buffer.from(masterKeyBase64, 'base64');
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `nutrix:${purpose}`, length));
}

/** Keyed hash for values we must look up but never store in the clear (OTP codes, IPs). */
export function hmacHex(key: Buffer, value: string): string {
  return createHmac('sha256', key).update(value).digest('hex');
}
