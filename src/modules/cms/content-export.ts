/**
 * Writes CMS-published content back to content/*.json so the repository stays the reviewable
 * record of what is live (`npm run content:export`). After the files are committed, the next
 * import sees matching hashes and hands those items back to the import (source 'import').
 */
import type { Model } from 'mongoose';
import type { ContentAdapter } from './adapters.js';
import type { CmsMeta } from './cms-meta.js';
import { cmsOwned } from './cms-meta.js';
import { publishedData, type ContentRevisionModel, type ContentType } from './revision.model.js';

export const CONTENT_FILES: Record<
  ContentType,
  { file: string; keyField: 'slug' | 'code'; wrapper?: 'exercises' }
> = {
  exercises: { file: 'content/exercises.json', keyField: 'slug', wrapper: 'exercises' },
  foods: { file: 'content/foods.json', keyField: 'slug' },
  recipes: { file: 'content/recipes.json', keyField: 'slug' },
  achievements: { file: 'content/achievements.json', keyField: 'code' },
};

type Entry = Record<string, unknown>;

export interface MergeResult {
  entries: Entry[];
  replaced: string[];
  added: string[];
  removed: string[];
}

/**
 * Applies updates to a file's entries: data replaces the entry with the same key (or is appended,
 * keeping file order), null removes it (retired in the CMS). Unchanged entries stay untouched.
 */
export function mergeEntries(
  entries: readonly Entry[],
  keyField: 'slug' | 'code',
  updates: ReadonlyMap<string, Entry | null>,
): MergeResult {
  const result: MergeResult = { entries: [], replaced: [], added: [], removed: [] };
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = String(entry[keyField]);
    if (!updates.has(key)) {
      result.entries.push(entry);
      continue;
    }
    seen.add(key);
    const next = updates.get(key);
    if (next === null || next === undefined) {
      result.removed.push(key);
      continue;
    }
    if (JSON.stringify(next) !== JSON.stringify(entry)) result.replaced.push(key);
    result.entries.push(next);
  }
  for (const [key, next] of updates) {
    if (seen.has(key) || next === null) continue;
    result.added.push(key);
    result.entries.push(next);
  }
  return result;
}

/** What the CMS owns for one type: key → content-format data, or null when retired there. */
export async function cmsUpdates(
  model: Model<object>,
  type: ContentType,
  adapter: ContentAdapter,
  revisions: ContentRevisionModel,
): Promise<Map<string, Entry | null>> {
  const owned: Map<string, CmsMeta> = await cmsOwned(model, CONTENT_FILES[type].keyField);
  const published = await publishedData(revisions, type, owned);
  const out = new Map<string, Entry | null>();
  for (const [key, meta] of owned) {
    if (meta.retired) {
      out.set(key, null);
      continue;
    }
    const data = published.get(key) ?? (await adapter.live(key))?.data;
    if (data) out.set(key, data);
  }
  return out;
}
