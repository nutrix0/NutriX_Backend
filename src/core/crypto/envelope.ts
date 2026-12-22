import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const FORMAT_VERSION = 'v1';

/** AES-256-GCM. `aad` binds ciphertext to its owner and field so it can't be swapped. */
export function encrypt(key: Buffer, plaintext: Buffer, aad: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [FORMAT_VERSION, nonce, ciphertext, tag]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

export function decrypt(key: Buffer, payload: string, aad: string): Buffer {
  const [version, nonce, ciphertext, tag, ...rest] = payload.split('.');
  if (version !== FORMAT_VERSION || !nonce || ciphertext === undefined || !tag || rest.length) {
    throw new Error('unsupported ciphertext format');
  }
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(nonce, 'base64url'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]);
}

/**
 * Wraps (encrypts) per-user data keys. The local implementation uses a master key from the
 * environment; a KMS-backed implementation can replace it without changing callers.
 */
export interface KeyWrapper {
  readonly keyId: string;
  wrap(dataKey: Buffer, context: string): Promise<string>;
  unwrap(wrapped: string, keyId: string, context: string): Promise<Buffer>;
}

export class LocalKeyWrapper implements KeyWrapper {
  private readonly masterKey: Buffer;

  constructor(
    masterKeyBase64: string,
    readonly keyId: string,
  ) {
    this.masterKey = Buffer.from(masterKeyBase64, 'base64');
    if (this.masterKey.length !== 32) throw new Error('master key must be 32 bytes');
  }

  wrap(dataKey: Buffer, context: string): Promise<string> {
    // Errors must reject the promise, not throw synchronously.
    return Promise.resolve().then(() => encrypt(this.masterKey, dataKey, `dek:${context}`));
  }

  unwrap(wrapped: string, keyId: string, context: string): Promise<Buffer> {
    if (keyId !== this.keyId) {
      return Promise.reject(new Error(`data key wrapped with unknown master key "${keyId}"`));
    }
    return Promise.resolve().then(() => decrypt(this.masterKey, wrapped, `dek:${context}`));
  }
}
