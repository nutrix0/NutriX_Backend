/**
 * Content workflow: draft → in_review → published, with rejection, withdrawal, retire/restore,
 * revision history and diffs. Drafts live in `content_revisions`; publishing writes the item to
 * its live collection in a transaction. See docs/cms.md and ADR 0013.
 *
 * Rules:
 * - At most one open revision (draft, in_review or rejected) per item.
 * - Edits, submit, reject and publish need the draft's current ETag (`If-Match`).
 * - Four-eyes: nobody who authored or edited a revision may publish it.
 * - A revision that changes safety-relevant fields (allergens, diet type, contraindications…)
 *   needs a review note to be published.
 */
import type { Model } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import type { TransactionRunner } from '../auth/auth.service.js';
import {
  LEGAL_DOCS,
  LEGAL_VERSIONS,
  type LegalDocId,
  type LegalDocuments,
} from '../legal/legal-documents.js';
import { RetireBlockedError, type ContentAdapter, type LiveStatus } from './adapters.js';
import type { ContentAudit, ContentAuditEvent } from './audit.js';
import { contentHash, type CmsMeta } from './cms-meta.js';
import { diffContent } from './diff.js';
import type { WebRevalidator } from './revalidate.js';
import {
  CONTENT_TYPES,
  OPEN_STATUSES,
  type ContentRevisionDoc,
  type ContentRevisionModel,
  type ContentType,
  type ContentVersionDoc,
  type RevisionEvent,
  type RevisionStatus,
} from './revision.model.js';

export interface Actor {
  id: string;
  role: string;
  /** Holds `content:publish`. */
  canPublish: boolean;
}

export interface CmsServiceDeps {
  revisions: ContentRevisionModel;
  versions: Model<ContentVersionDoc>;
  adapters: Record<ContentType, ContentAdapter>;
  transaction: TransactionRunner;
  audit: ContentAudit;
  revalidator: WebRevalidator;
  /** Drops in-memory library caches (exercise and nutrition libraries). */
  onLiveChange: (type: ContentType) => void;
  legal: LegalDocuments;
  logger: Logger;
  now?: () => Date;
}

export const etagOf = (r: Pick<ContentRevisionDoc, 'revision' | 'version'>) =>
  `"r${r.revision}-v${r.version}"`;

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

const validationFailed = (messages: string[], detail: string) =>
  errors.validation(
    messages
      .slice(0, 50)
      .map((message) => ({ path: 'body.data', message, code: 'content_invalid' })),
    detail,
  );

export class CmsService {
  constructor(private readonly deps: CmsServiceDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private adapter(type: ContentType) {
    return this.deps.adapters[type];
  }

  // ----- reads -----------------------------------------------------------------------------

  async overview() {
    const versions = new Map(
      (await this.deps.versions.find({}).lean<ContentVersionDoc[]>()).map((v) => [
        v._id,
        v.version,
      ]),
    );
    const open = await this.deps.revisions.aggregate<{
      _id: { type: ContentType; status: RevisionStatus };
      n: number;
    }>([
      { $match: { open: true } },
      { $group: { _id: { type: '$type', status: '$status' }, n: { $sum: 1 } } },
    ]);
    const openCount = (type: ContentType, status: RevisionStatus) =>
      open.find((o) => o._id.type === type && o._id.status === status)?.n ?? 0;
    return {
      types: await Promise.all(
        CONTENT_TYPES.map(async (type) => ({
          type,
          ...(await this.adapter(type).counts()),
          drafts: openCount(type, 'draft'),
          inReview: openCount(type, 'in_review'),
          rejected: openCount(type, 'rejected'),
          version: versions.get(type) ?? 0,
        })),
      ),
    };
  }

  async list(
    type: ContentType,
    query: {
      status?: LiveStatus | 'draft' | 'in_review' | 'rejected';
      q?: string;
      page: number;
      limit: number;
    },
  ) {
    const skip = (query.page - 1) * query.limit;
    if (query.status === 'draft' || query.status === 'in_review' || query.status === 'rejected') {
      const filter = { type, open: true, status: query.status };
      const [docs, total] = await Promise.all([
        this.deps.revisions
          .find(filter)
          .sort({ updatedAt: -1 })
          .skip(skip)
          .limit(query.limit)
          .lean<ContentRevisionDoc[]>(),
        this.deps.revisions.countDocuments(filter),
      ]);
      return {
        items: await Promise.all(
          docs.map(async (r) => {
            const live = await this.adapter(type).live(r.key);
            return {
              key: r.key,
              name: nameOf(r.data) ?? live?.name ?? r.key,
              status: live?.status ?? null,
              source: live?.cms?.source ?? (live ? 'import' : null),
              revision: live?.cms?.revision ?? null,
              updatedAt: r.updatedAt,
              openRevision: { revision: r.revision, status: r.status },
            };
          }),
        ),
        total,
        page: query.page,
        limit: query.limit,
      };
    }
    const { items, total } = await this.adapter(type).list({
      status: query.status,
      q: query.q,
      skip,
      limit: query.limit,
    });
    const open = await this.deps.revisions
      .find(
        { type, open: true, key: { $in: items.map((i) => i.key) } },
        { key: 1, revision: 1, status: 1 },
      )
      .lean<Pick<ContentRevisionDoc, 'key' | 'revision' | 'status'>[]>();
    const openOf = new Map(open.map((o) => [o.key, { revision: o.revision, status: o.status }]));
    return {
      items: items.map((i) => ({ ...i, openRevision: openOf.get(i.key) ?? null })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  /** Revisions waiting for something: in review (default), drafts or rejected; oldest first. */
  async queue(query: {
    status: 'draft' | 'in_review' | 'rejected';
    type?: ContentType | undefined;
    mine?: boolean | undefined;
    actorId: string;
    page: number;
    limit: number;
  }) {
    const filter = {
      open: true,
      status: query.status,
      ...(query.type ? { type: query.type } : {}),
      ...(query.mine ? { editors: query.actorId } : {}),
    };
    const [docs, total] = await Promise.all([
      this.deps.revisions
        .find(filter)
        .sort(query.status === 'in_review' ? { submittedAt: 1 } : { updatedAt: -1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .lean<ContentRevisionDoc[]>(),
      this.deps.revisions.countDocuments(filter),
    ]);
    return {
      items: docs.map((r) => ({
        ...this.summary(r),
        name: nameOf(r.data) ?? r.key,
        /** True when the caller may publish it (has the permission and didn't edit it). */
        reviewable: r.status === 'in_review' && !r.editors.includes(query.actorId),
      })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async item(type: ContentType, key: string) {
    const [live, open, history] = await Promise.all([
      this.adapter(type).live(key),
      this.openRevision(type, key),
      this.deps.revisions
        .find({ type, key }, { data: 0, events: 0 })
        .sort({ revision: -1 })
        .limit(50)
        .lean<ContentRevisionDoc[]>(),
    ]);
    if (!live && !open) throw errors.notFound(`No ${type} item ${key}.`);
    return {
      type,
      key,
      live: live
        ? {
            status: live.status,
            data: live.data,
            source: live.cms?.source ?? 'import',
            revision: live.cms?.revision ?? null,
            updatedBy: live.cms?.updatedBy ?? null,
            publishedAt: live.cms?.publishedAt ?? null,
            updatedAt: live.updatedAt ?? null,
          }
        : null,
      draft: open ? this.view(open) : null,
      history: history.map((r) => this.summary(r)),
    };
  }

  async revision(type: ContentType, key: string, revision: number) {
    const doc = await this.deps.revisions
      .findOne({ type, key, revision })
      .lean<ContentRevisionDoc>();
    if (!doc) throw errors.notFound(`No revision ${revision} of ${type} ${key}.`);
    return this.view(doc);
  }

  /** `from`/`to`: a revision number or 'live'. Default: live → open draft. */
  async diff(
    type: ContentType,
    key: string,
    from: number | 'live' | undefined,
    to: number | 'live' | undefined,
  ) {
    const load = async (which: number | 'live' | 'draft') => {
      if (which === 'live') return (await this.adapter(type).live(key))?.data;
      if (which === 'draft') return (await this.openRevision(type, key))?.data;
      const doc = await this.deps.revisions
        .findOne({ type, key, revision: which }, { data: 1 })
        .lean<ContentRevisionDoc>();
      if (!doc) throw errors.notFound(`No revision ${which} of ${type} ${key}.`);
      return doc.data;
    };
    const fromSide = from ?? 'live';
    const toSide = to ?? 'draft';
    const [a, b] = await Promise.all([load(fromSide), load(toSide)]);
    if (a === undefined && b === undefined)
      throw errors.notFound(`Nothing to compare for ${type} ${key}.`);
    return { type, key, from: fromSide, to: toSide, changes: diffContent(a, b) };
  }

  legalDocuments() {
    return {
      documents: LEGAL_DOCS.map((doc) => {
        const en = this.deps.legal.get(doc, 'en');
        const hi = this.deps.legal.get(doc, 'hi');
        return {
          doc,
          version: LEGAL_VERSIONS[doc],
          status: en.status,
          locales: hi.locale === 'hi' ? ['en', 'hi'] : ['en'],
        };
      }),
      note: 'Legal documents are versioned in the repository (legal/*.md) and reviewed by counsel; they are not editable here.',
    };
  }

  legalDocument(doc: LegalDocId, locale: 'en' | 'hi') {
    return this.deps.legal.get(doc, locale);
  }

  // ----- drafts ----------------------------------------------------------------------------

  /** Starts a draft for an item that doesn't exist yet. */
  async createNew(type: ContentType, actor: Actor, data: unknown) {
    const key = this.adapter(type).keyOf(data);
    if (!key)
      throw validationFailed(
        [`${type === 'achievements' ? 'code' : 'slug'} is required`],
        'The item needs a key.',
      );
    if (await this.adapter(type).live(key))
      throw errors.conflict(`${key} already exists; edit it instead.`);
    return this.insertDraft(type, key, actor, data, null, 'content.draft_created');
  }

  /** Starts a draft from the live item (optionally with changed data). */
  async startEdit(type: ContentType, key: string, actor: Actor, data?: unknown) {
    const live = await this.adapter(type).live(key);
    if (!live) throw errors.notFound(`No ${type} item ${key}.`);
    return this.insertDraft(
      type,
      key,
      actor,
      data ?? live.data,
      live.cms?.revision ?? 0,
      'content.draft_created',
    );
  }

  private async insertDraft(
    type: ContentType,
    key: string,
    actor: Actor,
    data: unknown,
    baseRevision: number | null,
    action: ContentAuditEvent['action'],
  ) {
    const open = await this.openRevision(type, key);
    if (open)
      throw errors.conflict(
        `${key} already has an open revision (${open.revision}, ${open.status}).`,
      );
    const validation = await this.adapter(type).validate(data, key);
    const last = await this.deps.revisions
      .findOne({ type, key }, { revision: 1 })
      .sort({ revision: -1 })
      .lean<ContentRevisionDoc>();
    const live = await this.adapter(type).live(key);
    const revision = Math.max(last?.revision ?? 0, live?.cms?.revision ?? 0) + 1;
    const now = this.now();
    try {
      const doc = await this.deps.revisions.create({
        type,
        key,
        revision,
        status: 'draft',
        open: true,
        data: validation.normalized ?? (data as Record<string, unknown>),
        baseRevision,
        authorId: actor.id,
        editors: [actor.id],
        validation: {
          errors: validation.errors,
          warnings: validation.warnings,
          safetyChanges: validation.safetyChanges,
        },
        events: [{ at: now, by: actor.id, action: 'created' }],
        version: 1,
      });
      await this.record(actor, action, type, key, revision);
      return {
        ...this.view(doc.toObject()),
        derived: validation.derived ?? null,
      };
    } catch (err) {
      if (isDuplicateKey(err)) throw errors.conflict(`${key} already has an open revision.`);
      throw err;
    }
  }

  async update(
    type: ContentType,
    key: string,
    actor: Actor,
    ifMatch: string | undefined,
    data: unknown,
  ) {
    const open = await this.requireOpen(type, key, ifMatch);
    if (open.status === 'in_review')
      throw errors.conflict(
        'This revision is in review; withdraw it or ask the reviewer to reject it first.',
      );
    const validation = await this.adapter(type).validate(data, key);
    const updated = await this.deps.revisions
      .findOneAndUpdate(
        { _id: open._id, version: open.version, open: true },
        {
          $set: {
            data: validation.normalized ?? data,
            status: 'draft',
            validation: {
              errors: validation.errors,
              warnings: validation.warnings,
              safetyChanges: validation.safetyChanges,
            },
          },
          $addToSet: { editors: actor.id },
          $push: { events: this.event(actor, 'edited') },
          $inc: { version: 1 },
        },
        { returnDocument: 'after' },
      )
      .lean<ContentRevisionDoc>();
    if (!updated) throw preconditionFailed();
    await this.record(actor, 'content.draft_edited', type, key, updated.revision);
    return { ...this.view(updated), derived: validation.derived ?? null };
  }

  async submit(type: ContentType, key: string, actor: Actor, ifMatch: string | undefined) {
    const open = await this.requireOpen(type, key, ifMatch);
    if (open.status === 'in_review') throw errors.conflict('Already in review.');
    const validation = await this.adapter(type).validate(open.data, key);
    if (validation.errors.length)
      throw validationFailed(validation.errors, 'Fix the problems before submitting.');
    const updated = await this.transition(open, actor, 'submitted', {
      status: 'in_review',
      submittedAt: this.now(),
      validation: {
        errors: [],
        warnings: validation.warnings,
        safetyChanges: validation.safetyChanges,
      },
    });
    await this.record(actor, 'content.submitted', type, key, updated.revision);
    return this.view(updated);
  }

  async comment(type: ContentType, key: string, actor: Actor, text: string) {
    const open = await this.openRevision(type, key);
    if (!open) throw errors.notFound(`${key} has no open revision.`);
    const updated = await this.deps.revisions
      .findOneAndUpdate(
        { _id: open._id, open: true },
        { $push: { events: this.event(actor, 'commented', text) } },
        { returnDocument: 'after' },
      )
      .lean<ContentRevisionDoc>();
    if (!updated) throw errors.conflict('The revision is no longer open.');
    await this.record(actor, 'content.commented', type, key, updated.revision, text);
    return this.view(updated);
  }

  async reject(
    type: ContentType,
    key: string,
    actor: Actor,
    ifMatch: string | undefined,
    comment: string,
  ) {
    const open = await this.requireOpen(type, key, ifMatch);
    if (open.status !== 'in_review')
      throw errors.conflict('Only revisions in review can be rejected.');
    const updated = await this.transition(
      open,
      actor,
      'rejected',
      { status: 'rejected', reviewerId: actor.id },
      comment,
    );
    await this.record(actor, 'content.rejected', type, key, updated.revision, comment);
    return this.view(updated);
  }

  async withdraw(type: ContentType, key: string, actor: Actor) {
    const open = await this.openRevision(type, key);
    if (!open) throw errors.notFound(`${key} has no open revision.`);
    if (!open.editors.includes(actor.id) && !actor.canPublish)
      throw new AppError(403, ErrorCode.FORBIDDEN, {
        detail: 'Only its editors or a publisher can withdraw this draft.',
      });
    const updated = await this.transition(open, actor, 'withdrawn', {
      status: 'withdrawn',
      open: false,
    });
    await this.record(actor, 'content.withdrawn', type, key, updated.revision);
    return this.view(updated);
  }

  async publish(
    type: ContentType,
    key: string,
    actor: Actor,
    ifMatch: string | undefined,
    reviewNote: string | undefined,
  ) {
    const open = await this.requireOpen(type, key, ifMatch);
    if (open.status !== 'in_review')
      throw errors.conflict('Submit the revision for review before publishing.');
    if (open.editors.includes(actor.id) || open.authorId === actor.id)
      throw new AppError(403, ErrorCode.FORBIDDEN, {
        detail: 'Four-eyes rule: someone who did not write or edit this revision must publish it.',
      });
    const adapter = this.adapter(type);
    // Re-check against the current library (it may have changed since submission).
    const validation = await adapter.validate(open.data, key);
    if (validation.errors.length)
      throw validationFailed(validation.errors, 'The revision no longer validates.');
    const note = reviewNote?.trim();
    if (validation.safetyChanges.length && !note)
      throw validationFailed(
        [`safety-relevant changes need a review note: ${validation.safetyChanges.join(', ')}`],
        'Add a review note explaining how the safety-relevant changes were checked.',
      );
    const data = validation.normalized ?? open.data;
    const now = this.now();
    const meta: CmsMeta = {
      source: 'cms',
      contentHash: contentHash(data),
      revision: open.revision,
      updatedBy: actor.id,
      publishedAt: now,
    };
    let extraPaths: string[] = [];
    const published = await this.deps.transaction(async (session) => {
      const claimed = await this.deps.revisions
        .findOneAndUpdate(
          { _id: open._id, version: open.version, status: 'in_review', open: true },
          {
            $set: {
              status: 'published',
              open: false,
              data,
              reviewerId: actor.id,
              publishedAt: now,
              validation: {
                errors: [],
                warnings: validation.warnings,
                safetyChanges: validation.safetyChanges,
              },
              ...(note ? { reviewNote: note } : {}),
            },
            $push: { events: this.event(actor, 'published', note) },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session },
        )
        .lean<ContentRevisionDoc>();
      if (!claimed) throw preconditionFailed();
      await this.deps.revisions.updateMany(
        { type, key, status: 'published', revision: { $ne: open.revision } },
        { $set: { status: 'superseded' }, $push: { events: this.event(actor, 'superseded') } },
        { session },
      );
      extraPaths = (await adapter.publish(data, meta, session)).extraPaths;
      return claimed;
    });
    await this.afterLiveChange(type, [key], extraPaths);
    await this.record(actor, 'content.published', type, key, published.revision, note);
    return this.view(published);
  }

  // ----- live retire / restore --------------------------------------------------------------

  async retire(type: ContentType, key: string, actor: Actor, note: string) {
    return this.setLive(type, key, actor, note, true);
  }

  async restore(type: ContentType, key: string, actor: Actor, note: string) {
    return this.setLive(type, key, actor, note, false);
  }

  private async setLive(
    type: ContentType,
    key: string,
    actor: Actor,
    note: string,
    retire: boolean,
  ) {
    const adapter = this.adapter(type);
    const live = await adapter.live(key);
    if (!live) throw errors.notFound(`No ${type} item ${key}.`);
    if (retire === (live.status === 'retired'))
      throw errors.conflict(retire ? `${key} is already retired.` : `${key} is not retired.`);
    const meta: CmsMeta = {
      source: 'cms',
      contentHash: live.cms?.source === 'cms' ? live.cms.contentHash : contentHash(live.data),
      ...(live.cms?.revision !== undefined ? { revision: live.cms.revision } : {}),
      updatedBy: actor.id,
      publishedAt: this.now(),
      ...(retire ? { retired: true } : {}),
    };
    try {
      if (retire) await adapter.retire(key, meta);
      else await adapter.restore(key, meta);
    } catch (err) {
      if (err instanceof RetireBlockedError) throw errors.conflict(err.message);
      throw err;
    }
    await this.afterLiveChange(type, [key], []);
    await this.record(
      actor,
      retire ? 'content.retired' : 'content.restored',
      type,
      key,
      live.cms?.revision,
      note,
    );
    return this.item(type, key);
  }

  // ----- internals ---------------------------------------------------------------------------

  private async afterLiveChange(type: ContentType, keys: string[], extraPaths: string[]) {
    const v = await this.deps.versions
      .findOneAndUpdate(
        { _id: type },
        { $inc: { version: 1 }, $set: { updatedAt: this.now() } },
        { upsert: true, returnDocument: 'after' },
      )
      .lean<ContentVersionDoc>();
    try {
      this.deps.onLiveChange(type);
    } catch (err) {
      this.deps.logger.warn({ err, type }, 'library cache invalidation failed');
    }
    const paths = [
      ...new Set([...keys.flatMap((k) => this.adapter(type).webPaths(k)), ...extraPaths]),
    ];
    if (paths.length) this.deps.revalidator.notify({ type, keys, paths, version: v.version });
  }

  private openRevision(type: ContentType, key: string) {
    return this.deps.revisions
      .findOne({ type, key, open: true, status: { $in: OPEN_STATUSES } })
      .lean<ContentRevisionDoc>();
  }

  private async requireOpen(type: ContentType, key: string, ifMatch: string | undefined) {
    if (!ifMatch)
      throw new AppError(428, ErrorCode.PRECONDITION_REQUIRED, {
        detail: 'Send If-Match with the ETag of the draft you last read.',
      });
    const open = await this.openRevision(type, key);
    if (!open) throw errors.notFound(`${key} has no open revision.`);
    if (etagOf(open) !== ifMatch) throw preconditionFailed();
    return open;
  }

  private async transition(
    open: ContentRevisionDoc,
    actor: Actor,
    action: RevisionEvent['action'],
    set: Record<string, unknown>,
    note?: string,
  ) {
    const updated = await this.deps.revisions
      .findOneAndUpdate(
        { _id: open._id, version: open.version, open: true },
        { $set: set, $push: { events: this.event(actor, action, note) }, $inc: { version: 1 } },
        { returnDocument: 'after' },
      )
      .lean<ContentRevisionDoc>();
    if (!updated) throw preconditionFailed();
    return updated;
  }

  private event(actor: Actor, action: RevisionEvent['action'], note?: string): RevisionEvent {
    return { at: this.now(), by: actor.id, action, ...(note ? { note } : {}) };
  }

  private async record(
    actor: Actor,
    action: ContentAuditEvent['action'],
    type: ContentType,
    key: string,
    revision?: number,
    note?: string,
  ) {
    try {
      await this.deps.audit.record({
        actorId: actor.id,
        actorRole: actor.role,
        action,
        type,
        key,
        ...(revision !== undefined ? { revision } : {}),
        ...(note ? { note } : {}),
      });
    } catch (err) {
      // The revision history already holds the event; a failing sink must not undo the action.
      this.deps.logger.error({ err, action, type, key }, 'content audit failed');
    }
  }

  private summary(r: ContentRevisionDoc) {
    return {
      type: r.type,
      key: r.key,
      revision: r.revision,
      status: r.status,
      baseRevision: r.baseRevision,
      authorId: r.authorId,
      editors: r.editors,
      reviewerId: r.reviewerId ?? null,
      submittedAt: r.submittedAt ?? null,
      publishedAt: r.publishedAt ?? null,
      errorCount: r.validation.errors.length,
      safetyChanges: r.validation.safetyChanges,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  private view(r: ContentRevisionDoc) {
    return {
      ...this.summary(r),
      etag: etagOf(r),
      data: r.data,
      reviewNote: r.reviewNote ?? null,
      validation: r.validation,
      events: r.events.map((e) => ({ at: e.at, by: e.by, action: e.action, note: e.note ?? null })),
    };
  }
}

const preconditionFailed = () =>
  new AppError(412, ErrorCode.PRECONDITION_FAILED, {
    detail: 'The draft changed since you read it. Reload it and try again.',
  });

function nameOf(data: Record<string, unknown>): string | undefined {
  const n = (data.name ?? data.title) as { en?: unknown } | undefined;
  return typeof n?.en === 'string' ? n.en : undefined;
}
