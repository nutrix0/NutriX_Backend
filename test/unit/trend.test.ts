import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { emaSeries, linearTrend, tCritical95, type WeighIn } from '../../src/engine/index.js';

const DAY = 86_400_000;
const day = (d: number, weightKg: number): WeighIn => ({
  at: Date.UTC(2026, 0, 1) + d * DAY,
  weightKg,
});

describe('emaSeries', () => {
  it('starts at the first weigh-in and moves halfway after one half-life', () => {
    const out = emaSeries([day(0, 70), day(7, 68)], 7);
    expect(out[0]?.weightKg).toBe(70);
    expect(out[1]?.weightKg).toBeCloseTo(69, 10);
  });

  it('sorts input and weights gaps by elapsed time', () => {
    const daily = emaSeries([day(0, 70), day(1, 68)], 7)[1]?.weightKg ?? 0;
    const gap = emaSeries([day(14, 68), day(0, 70)], 7)[1]?.weightKg ?? 0;
    expect(daily).toBeGreaterThan(69.8); // one day moves it a little
    expect(gap).toBeCloseTo(68.5, 10); // two half-lives move it 75%
  });

  it('stays within the range of the data', async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            d: fc.integer({ min: 0, max: 365 }),
            w: fc.double({ min: 30, max: 300, noNaN: true }),
          }),
          {
            minLength: 1,
            maxLength: 60,
          },
        ),
        (rows) => {
          const pts = rows.map((r) => day(r.d, r.w));
          const min = Math.min(...pts.map((p) => p.weightKg));
          const max = Math.max(...pts.map((p) => p.weightKg));
          for (const p of emaSeries(pts)) {
            expect(p.weightKg).toBeGreaterThanOrEqual(min - 1e-9);
            expect(p.weightKg).toBeLessThanOrEqual(max + 1e-9);
          }
        },
      ),
    );
  });

  it('rejects a non-positive half-life', () => {
    expect(() => emaSeries([], 0)).toThrow(RangeError);
  });
});

describe('linearTrend', () => {
  it('needs at least 4 weigh-ins over 7 days', () => {
    expect(linearTrend([day(0, 70), day(3, 69.8), day(7, 69.5)])).toBeNull();
    expect(linearTrend([day(0, 70), day(1, 69.8), day(2, 69.7), day(3, 69.5)])).toBeNull();
  });

  it('recovers an exact slope with zero error', () => {
    const pts = [0, 7, 14, 21, 28].map((d) => day(d, 80 - (0.5 * d) / 7));
    expect(linearTrend(pts)).toEqual({
      slopeKgPerWeek: -0.5,
      standardErrorKgPerWeek: 0,
      ci95KgPerWeek: { min: -0.5, max: -0.5 },
      n: 5,
      spanDays: 28,
    });
  });

  it('reports a confidence interval that contains the slope and widens with noise', () => {
    const noisy = [0, 2, 4, 7, 9, 11, 14].map((d, i) =>
      day(d, 75 - (0.3 * d) / 7 + (i % 2 ? 0.6 : -0.6)),
    );
    const t = linearTrend(noisy);
    expect(t).not.toBeNull();
    expect(t!.ci95KgPerWeek.min).toBeLessThan(t!.slopeKgPerWeek);
    expect(t!.ci95KgPerWeek.max).toBeGreaterThan(t!.slopeKgPerWeek);
    expect(t!.standardErrorKgPerWeek).toBeGreaterThan(0);
  });

  it('uses conservative t critical values', () => {
    expect(tCritical95(2)).toBe(4.303);
    expect(tCritical95(11)).toBe(2.228); // nearest tabulated df below
    expect(tCritical95(500)).toBe(1.96);
    expect(() => tCritical95(0)).toThrow(RangeError);
  });
});
