/**
 * Content-management metadata stored on every live content document (exercises, foods, recipes,
 * achievements), and the canonical content hash shared by the import scripts and the CMS.
 *
 * `source` says who wrote the live revision: 'import' (content/*.json via the import scripts) or
 * 'cms' (published from the admin dashboard). The import scripts never overwrite a live document
 * whose source is 'cms' unless the file has caught up (its item hashes to `contentHash`). See
 * ADR 0013.
 */
import { createHash } from 'node:crypto';
import { Schema } from 'mongoose';

export const CMS_SOURCES = ['import', 'cms'] as const;
export type CmsSource = (typeof CMS_SOURCES)[number];

export interface CmsMeta {
  source: CmsSource;
  /** sha256 of the item in content-file format (see `contentHash`). */
  contentHash: string;
  /** CMS revision number of the live content (absent for import-origin content). */
  revision?: number;
  updatedBy?: string;
  publishedAt?: Date;
  /** True when the CMS retired the item (the import must not bring it back). */
  retired?: boolean;
}

export const cmsMetaSchema = new Schema(
  {
    source: { type: String, enum: CMS_SOURCES, required: true },
    contentHash: { type: String, required: true },
    revision: Number,
    updatedBy: String,
    publishedAt: Date,
    retired: Boolean,
  },
  { _id: false },
);

/** JSON with object keys sorted at every level (undefined members dropped, as JSON does). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // JSON.stringify(undefined) yields undefined at runtime.
    const json = JSON.stringify(value) as string | undefined;
    return json ?? 'null';
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Canonical hash of one content item in file format (after schema defaults are applied). */
export const contentHash = (item: unknown): string =>
  createHash('sha256').update(stableStringify(item)).digest('hex');

/** The import decision for one file item, given the live document's CMS metadata. */
export type ImportDecision = 'write' | 'conflict';

/**
 * A file item may be written unless the live document came from the CMS and the file disagrees
 * (or the CMS retired it). A file that matches the CMS revision hands the item back to the import.
 */
export function importDecision(meta: CmsMeta | undefined, itemHash: string): ImportDecision {
  if (!meta || meta.source !== 'cms') return 'write';
  if (meta.retired) return 'conflict';
  return meta.contentHash === itemHash ? 'write' : 'conflict';
}

/** Metadata written by the import scripts. */
export const importMeta = (hash: string): CmsMeta => ({ source: 'import', contentHash: hash });

/** Live documents whose current revision came from the CMS, by key (slug or code). */
export async function cmsOwned(
  model: {
    find: (filter: object, projection: object) => { lean: <T>() => PromiseLike<T> };
  },
  keyField: 'slug' | 'code',
): Promise<Map<string, CmsMeta>> {
  const docs = await model
    .find({ 'cms.source': 'cms' }, { [keyField]: 1, cms: 1 })
    .lean<({ cms?: CmsMeta } & Record<string, unknown>)[]>();
  const out = new Map<string, CmsMeta>();
  for (const d of docs) if (d.cms) out.set(String(d[keyField]), d.cms);
  return out;
}

/** Filter that leaves CMS-owned documents alone (used by the importers' retire passes). */
export const NOT_CMS_OWNED = { 'cms.source': { $ne: 'cms' } } as const;
