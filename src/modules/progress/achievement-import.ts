import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ACHIEVEMENT_METRICS } from '../../engine/progress/achievements.js';
import {
  cmsOwned,
  contentHash,
  importDecision,
  importMeta,
  NOT_CMS_OWNED,
  type CmsMeta,
} from '../cms/cms-meta.js';
import type { AchievementDoc } from './progress.models.js';
import type { Model } from 'mongoose';

const Localized = z
  .object({ en: z.string().min(1).max(120), hi: z.string().min(1).max(160) })
  .strict();

export const AchievementContent = z
  .object({
    code: z.string().regex(/^[a-z0-9_]{3,40}$/),
    category: z.enum([
      'workouts',
      'strength',
      'consistency',
      'nutrition',
      'hydration',
      'body',
      'recovery',
      'activity',
    ]),
    metric: z.enum(ACHIEVEMENT_METRICS),
    threshold: z.number().positive(),
    icon: z.string().regex(/^[a-z-]{2,30}$/),
    title: Localized,
    description: Localized,
  })
  .strict();
export type AchievementContent = z.infer<typeof AchievementContent>;

/** Validates the whole file; problems are human-readable lines. */
export function checkAchievementFile(raw: unknown): {
  problems: string[];
  items: AchievementContent[];
} {
  const parsed = z.array(AchievementContent).min(1).safeParse(raw);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      items: [],
    };
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const a of parsed.data) {
    if (seen.has(a.code)) problems.push(`${a.code}: duplicate code`);
    seen.add(a.code);
  }
  return { problems, items: problems.length ? [] : parsed.data };
}

export const hashOf = (a: AchievementContent, order: number) =>
  createHash('sha256')
    .update(JSON.stringify({ ...a, order }))
    .digest('hex');

/**
 * Upserts the badge definitions by code (idempotent). Badges missing from the file are
 * deactivated, never deleted: users keep badges they earned.
 */
export async function importAchievements(model: Model<AchievementDoc>, raw: unknown) {
  const { problems, items } = checkAchievementFile(raw);
  if (problems.length) throw new Error(`achievements content invalid:\n${problems.join('\n')}`);
  const report = {
    created: 0,
    updated: 0,
    unchanged: 0,
    deactivated: 0,
    conflicts: [] as string[],
  };
  const existing = new Map(
    (
      await model
        .find({}, { code: 1, contentHash: 1, active: 1, cms: 1 })
        .lean<Pick<AchievementDoc, 'code' | 'contentHash' | 'active' | 'cms'>[]>()
    ).map((d) => [d.code, d]),
  );
  const owned: Map<string, CmsMeta> = await cmsOwned(model, 'code');
  for (const [order, a] of items.entries()) {
    const itemHash = contentHash(a);
    if (importDecision(owned.get(a.code), itemHash) === 'conflict') {
      report.conflicts.push(a.code);
      continue;
    }
    const orderedHash = hashOf(a, order);
    const prior = existing.get(a.code);
    if (
      prior?.contentHash === orderedHash &&
      prior.active &&
      prior.cms?.source === 'import' &&
      prior.cms.contentHash === itemHash
    ) {
      report.unchanged += 1;
      continue;
    }
    await model.updateOne(
      { code: a.code },
      {
        $set: { ...a, order, active: true, contentHash: orderedHash, cms: importMeta(itemHash) },
      },
      { upsert: true },
    );
    if (prior) report.updated += 1;
    else report.created += 1;
  }
  const codes = items.map((a) => a.code);
  const res = await model.updateMany(
    { code: { $nin: codes }, active: true, ...NOT_CMS_OWNED },
    { $set: { active: false } },
  );
  report.deactivated = res.modifiedCount;
  return report;
}
