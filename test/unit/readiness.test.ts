import { describe, expect, it } from 'vitest';
import { runReadiness } from '../../src/modules/system/readiness.js';

describe('runReadiness', () => {
  it('is ready when every required check passes, even if optional ones fail', async () => {
    const report = await runReadiness([
      { name: 'db', required: true, check: () => Promise.resolve(undefined) },
      { name: 'worker', required: false, check: () => Promise.reject(new Error('no heartbeat')) },
    ]);
    expect(report.ready).toBe(true);
    expect(report.checks.db?.status).toBe('up');
    expect(report.checks.worker).toMatchObject({
      status: 'down',
      required: false,
      error: 'no heartbeat',
    });
  });

  it('is not ready when a required check fails', async () => {
    const report = await runReadiness([
      { name: 'db', required: true, check: () => Promise.reject(new Error('down')) },
    ]);
    expect(report.ready).toBe(false);
  });

  it('fails checks that exceed the timeout', async () => {
    const report = await runReadiness(
      [{ name: 'slow', required: true, check: () => new Promise(() => undefined) }],
      50,
    );
    expect(report.ready).toBe(false);
    expect(report.checks.slow?.error).toBe('timed out after 50ms');
  });

  it('includes details returned by a check', async () => {
    const report = await runReadiness([
      { name: 'worker', required: false, check: () => Promise.resolve({ lastSeenAt: 'x' }) },
    ]);
    expect(report.checks.worker?.details).toEqual({ lastSeenAt: 'x' });
  });
});
