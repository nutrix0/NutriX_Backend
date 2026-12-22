import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/core/logger.js';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      done();
    },
  });
  return { lines, stream };
}

const env = {
  LOG_LEVEL: 'info',
  LOG_PRETTY: false,
  NODE_ENV: 'test',
  APP_VERSION: '1.2.3',
} as const;

describe('createLogger', () => {
  it('writes structured JSON with service metadata', () => {
    const { lines, stream } = capture();
    createLogger(env, 'nutrix-api', stream).info({ userRef: 'u1' }, 'hello');
    expect(lines[0]).toMatchObject({
      level: 'info',
      service: 'nutrix-api',
      version: '1.2.3',
      msg: 'hello',
      userRef: 'u1',
    });
    expect(typeof lines[0]?.time).toBe('string');
  });

  it('redacts credentials and personal data', () => {
    const { lines, stream } = capture();
    createLogger(env, 'nutrix-api', stream).info(
      {
        req: { headers: { authorization: 'Bearer abc.def', cookie: 'sid=1' } },
        body: {
          email: 'user@example.com',
          password: 'hunter2',
          phone: '+919999999999',
          weightKg: 70,
        },
        config: { MONGODB_URI: 'mongodb+srv://u:p@h/' },
      },
      'sensitive',
    );
    const serialized = JSON.stringify(lines[0]);
    for (const secret of [
      'abc.def',
      'sid=1',
      'user@example.com',
      'hunter2',
      '+919999999999',
      'u:p@h',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('"weightKg":70');
    expect(serialized).toContain('[REDACTED]');
  });
});
