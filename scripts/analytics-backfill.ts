/**
 * Recomputes the daily analytics roll-up for a range of India-time days.
 *   npm run analytics:backfill -- --from 2026-12-01 [--to 2026-12-22]
 * Default --to: yesterday. Idempotent (each day is overwritten).
 */
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { DateOnly } from '../src/modules/auth/auth.schemas.js';
import {
  addDays,
  istDay,
  MAX_ANALYTICS_RANGE_DAYS,
} from '../src/modules/admin/analytics.service.js';
import { withServices } from './admin-runtime.js';

/* eslint-disable no-console */
const { values } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' } } });
const parsed = z.object({ from: DateOnly, to: DateOnly.optional() }).safeParse(values);
if (!parsed.success) {
  console.error('✗ usage: npm run analytics:backfill -- --from YYYY-MM-DD [--to YYYY-MM-DD]');
  process.exit(1);
}
const to = parsed.data.to ?? addDays(istDay(new Date()), -1);
const { from } = parsed.data;
if (from > to) {
  console.error('✗ --from must not be after --to');
  process.exit(1);
}
if (addDays(from, MAX_ANALYTICS_RANGE_DAYS) <= to) {
  console.error(`✗ at most ${MAX_ANALYTICS_RANGE_DAYS} days at a time`);
  process.exit(1);
}
const n = await withServices('nutrix-analytics-backfill', (s) =>
  s.admin.analytics.backfill(from, to),
);
console.log(`✓ Rolled up ${n} day(s), ${from} → ${to}.`);
