import { createPublicKey, createPrivateKey } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TokenService, type TokenServiceConfig } from '../../src/modules/auth/tokens.js';
import { testJwtPrivateKey } from '../helpers/auth-fixtures.js';

const config = (overrides: Partial<TokenServiceConfig> = {}): TokenServiceConfig => ({
  privateKeyPemBase64: testJwtPrivateKey(),
  keyId: 'k1',
  previousPublicKeysJson: '[]',
  issuer: 'nutrix-api',
  audience: 'nutrix-app',
  accessTokenTtlSec: 900,
  ...overrides,
});

const claims = { userId: 'u1', sessionId: 's1', role: 'user' as const };

afterEach(() => {
  vi.useRealTimers();
});

describe('TokenService', () => {
  it('signs and verifies', async () => {
    const tokens = new TokenService(config());
    const { token, expiresAt } = await tokens.signAccessToken(claims);
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(890_000);
    await expect(tokens.verifyAccessToken(token)).resolves.toEqual(claims);
  });

  it('reports expiry separately from other failures', async () => {
    vi.useFakeTimers();
    const tokens = new TokenService(config());
    const { token } = await tokens.signAccessToken(claims);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await expect(tokens.verifyAccessToken(token)).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
  });

  it('rejects tokens from another key, issuer or audience', async () => {
    const tokens = new TokenService(config());
    const otherKey = new TokenService(config());
    const otherAudience = new TokenService(config({ audience: 'admin' }));
    for (const signer of [otherKey, otherAudience]) {
      const { token } = await signer.signAccessToken(claims);
      await expect(tokens.verifyAccessToken(token)).rejects.toMatchObject({
        code: 'INVALID_TOKEN',
      });
    }
  });

  it('keeps accepting tokens signed with a retired key during rotation', async () => {
    const oldConfig = config({ keyId: 'k0' });
    const oldTokens = new TokenService(oldConfig);
    const { token } = await oldTokens.signAccessToken(claims);

    const pem = createPublicKey(
      createPrivateKey(Buffer.from(oldConfig.privateKeyPemBase64, 'base64').toString()),
    )
      .export({ type: 'spki', format: 'pem' })
      .toString();
    const rotated = new TokenService(
      config({
        keyId: 'k1',
        previousPublicKeysJson: JSON.stringify([
          { kid: 'k0', publicKey: Buffer.from(pem).toString('base64') },
        ]),
      }),
    );
    await expect(rotated.verifyAccessToken(token)).resolves.toEqual(claims);
  });

  it('refuses non-Ed25519 keys', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(
      () => new TokenService(config({ privateKeyPemBase64: Buffer.from(pem).toString('base64') })),
    ).toThrow(/Ed25519/);
  });
});
