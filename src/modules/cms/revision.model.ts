import { Schema, model, type Model, type Types } from 'mongoose';

/** Content types managed in the CMS (route segment = type). */
export const CONTENT_TYPES = ['exercises', 'foods', 'recipes', 'achievements'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

/**
 * Revision lifecycle. `draft`, `in_review` and `rejected` are open (at most one open revision per
 * item); `published`, `superseded` and `withdrawn` are closed history.
 */
export const REVISION_STATUSES = [
  'draft',
  'in_review',
  'rejected',
  'published',
  'superseded',
  'withdrawn',
] as const;
export type RevisionStatus = (typeof REVISION_STATUSES)[number];
export const OPEN_STATUSES: readonly RevisionStatus[] = ['draft', 'in_review', 'rejected'];

export const REVISION_ACTIONS = [
  'created',
  'edited',
  'submitted',
  'commented',
  'rejected',
  'published',
  'withdrawn',
  'superseded',
] as const;
export type RevisionAction = (typeof REVISION_ACTIONS)[number];

export interface RevisionEvent {
  at: Date;
  by: string;
  action: RevisionAction;
  note?: string;
}

export interface RevisionValidation {
  errors: string[];
  warnings: string[];
  /** Safety-relevant fields this revision changes (publishing then needs a review note). */
  safetyChanges: string[];
}

export interface ContentRevisionDoc {
  _id: Types.ObjectId;
  type: ContentType;
  /** Slug (exercises, foods, recipes) or code (achievements). */
  key: string;
  revision: number;
  status: RevisionStatus;
  /** Partial-unique flag: true while the revision is draft, in_review or rejected. */
  open: boolean;
  /** The item in content-file format (what `npm run content:export` writes back). */
  data: Record<string, unknown>;
  /** Live revision this draft started from (0 = the import-origin live item, null = new item). */
  baseRevision: number | null;
  authorId: string;
  /** Everyone who changed `data`; none of them may publish it (four-eyes rule). */
  editors: string[];
  submittedAt?: Date;
  reviewerId?: string;
  reviewNote?: string;
  publishedAt?: Date;
  validation: RevisionValidation;
  events: RevisionEvent[];
  /** Optimistic-concurrency counter (ETag "r<revision>-v<version>"). */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const eventSchema = new Schema(
  {
    at: { type: Date, required: true },
    by: { type: String, required: true },
    action: { type: String, enum: REVISION_ACTIONS, required: true },
    note: String,
  },
  { _id: false },
);

const revisionSchema = new Schema(
  {
    type: { type: String, enum: CONTENT_TYPES, required: true },
    key: { type: String, required: true },
    revision: { type: Number, required: true },
    status: { type: String, enum: REVISION_STATUSES, required: true },
    open: { type: Boolean, required: true },
    data: { type: Schema.Types.Mixed, required: true },
    baseRevision: { type: Number, default: null },
    authorId: { type: String, required: true },
    editors: { type: [String], default: [] },
    submittedAt: Date,
    reviewerId: String,
    reviewNote: String,
    publishedAt: Date,
    validation: {
      errors: { type: [String], default: [] },
      warnings: { type: [String], default: [] },
      safetyChanges: { type: [String], default: [] },
    },
    events: { type: [eventSchema], default: [] },
    version: { type: Number, required: true, default: 1 },
  },
  { collection: 'content_revisions', timestamps: true, minimize: false },
);

// Mirrored by migration 20270102000000-cms.
revisionSchema.index({ type: 1, key: 1, revision: 1 }, { unique: true, name: 'type_key_revision' });
revisionSchema.index(
  { type: 1, key: 1 },
  { unique: true, name: 'one_open_per_item', partialFilterExpression: { open: true } },
);
revisionSchema.index({ status: 1, type: 1, submittedAt: 1 }, { name: 'status_type_submitted' });

export type ContentRevisionModel = Model<ContentRevisionDoc>;
export const ContentRevision = model(
  'ContentRevision',
  revisionSchema,
) as unknown as ContentRevisionModel;

/** Per-type content version, bumped on every publish, retire or restore (cache busting). */
export interface ContentVersionDoc {
  _id: ContentType;
  version: number;
  updatedAt: Date;
}
const contentVersionSchema = new Schema(
  {
    _id: { type: String, enum: CONTENT_TYPES },
    version: { type: Number, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'content_versions', versionKey: false },
);
export const ContentVersion = model(
  'ContentVersion',
  contentVersionSchema,
) as unknown as Model<ContentVersionDoc>;

/** Published data of the live CMS revisions, by key (used by the importers). */
export async function publishedData(
  revisions: ContentRevisionModel,
  type: ContentType,
  live: ReadonlyMap<string, { revision?: number }>,
): Promise<Map<string, Record<string, unknown>>> {
  const pairs = [...live]
    .filter(([, m]) => m.revision !== undefined)
    .map(([key, m]) => ({ key, revision: m.revision }));
  if (!pairs.length) return new Map();
  const docs = await revisions
    .find({ type, $or: pairs }, { key: 1, data: 1 })
    .lean<Pick<ContentRevisionDoc, 'key' | 'data'>[]>();
  return new Map(docs.map((d) => [d.key, d.data]));
}
