import { describe, expect, it } from 'vitest';
import type { SystemConfigModel } from '../../src/modules/system/system-config.model.js';
import { SystemConfigService } from '../../src/modules/system/system-config.service.js';
import { silentLogger } from '../helpers/fixtures.js';

/** Fake model whose result can change between calls; counts reads. */
function switchableModel() {
  const state = { docs: [] as { key: string; value: unknown }[] | Error, reads: 0 };
  const model = {
    find: () => ({
      lean: () => {
        state.reads += 1;
        return state.docs instanceof Error
          ? Promise.reject(state.docs)
          : Promise.resolve(state.docs);
      },
    }),
  } as unknown as SystemConfigModel;
  return { state, model };
}

describe('SystemConfigService', () => {
  it('caches for the TTL, then re-reads', async () => {
    let now = 0;
    const { state, model } = switchableModel();
    const service = new SystemConfigService(model, silentLogger, {
      cacheTtlMs: 1_000,
      now: () => now,
    });

    await service.getAppConfig();
    state.docs = [{ key: 'app.android.minVersion', value: '3.0.0' }];
    expect((await service.getAppConfig()).android.minVersion).toBe('1.0.0');
    expect(state.reads).toBe(1);

    now = 1_001;
    expect((await service.getAppConfig()).android.minVersion).toBe('3.0.0');
    expect(state.reads).toBe(2);
  });

  it('serves the last good value when the database fails', async () => {
    let now = 0;
    const { state, model } = switchableModel();
    state.docs = [{ key: 'app.android.minVersion', value: '2.5.0' }];
    const service = new SystemConfigService(model, silentLogger, {
      cacheTtlMs: 10,
      now: () => now,
    });
    await service.getAppConfig();

    state.docs = new Error('db down');
    now = 100;
    expect((await service.getAppConfig()).android.minVersion).toBe('2.5.0');
  });
});
