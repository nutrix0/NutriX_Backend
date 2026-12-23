import { Router, type Request } from 'express';
import { z } from 'zod';
import { validateRequest } from '../../core/http/validate.js';
import { jsonContent, problemResponse, type ApiRegistry } from '../../core/openapi/registry.js';
import { authOf } from '../auth/auth.middleware.js';
import { LEGAL_DOCS } from '../legal/legal-documents.js';
import { hasPermission } from '../users/roles.js';
import type { CmsService } from './cms.service.js';
import type { AdminGuard } from './guard.js';
import { CONTENT_TYPES, REVISION_ACTIONS, REVISION_STATUSES } from './revision.model.js';

const TypeParams = z.object({ type: z.enum(CONTENT_TYPES) });
const Key = z
  .string()
  .regex(/^[a-z0-9_]+(-[a-z0-9_]+)*$/)
  .max(80);
const ItemParams = TypeParams.extend({ key: Key });
const RevisionParams = ItemParams.extend({ revision: z.coerce.number().int().min(1) });
const Paging = {
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
};
const ListQuery = z.object({
  status: z.enum(['published', 'retired', 'draft', 'in_review', 'rejected']).optional(),
  q: z.string().trim().max(80).optional(),
  ...Paging,
});
const QueueQuery = z.object({
  status: z.enum(['draft', 'in_review', 'rejected']).default('in_review'),
  type: z.enum(CONTENT_TYPES).optional(),
  mine: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  ...Paging,
});
const Side = z.union([z.literal('live'), z.coerce.number().int().min(1)]);
const DiffQuery = z.object({ from: Side.optional(), to: Side.optional() });
const LegalParams = z.object({ doc: z.enum(LEGAL_DOCS) });
const LegalQuery = z.object({ locale: z.enum(['en', 'hi']).default('en') });

const ContentData = z
  .record(z.string(), z.unknown())
  .describe('The item in content-file format (content/*.json)')
  .meta({ id: 'ContentData' });
const DataBody = z.object({ data: ContentData }).strict();
const OptionalDataBody = z.object({ data: ContentData.optional() }).strict();
const TextBody = z.object({ text: z.string().trim().min(1).max(2000) }).strict();
const RejectBody = z.object({ comment: z.string().trim().min(1).max(2000) }).strict();
const PublishBody = z
  .object({
    reviewNote: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe('Required when the revision changes safety-relevant fields'),
  })
  .strict();
const NoteBody = z.object({ note: z.string().trim().min(3).max(2000) }).strict();
const IfMatch = z.object({ 'If-Match': z.string().describe('ETag of the draft, e.g. "r3-v2"') });

// ----- response schemas --------------------------------------------------------------------

const Validation = z
  .object({
    errors: z.array(z.string()),
    warnings: z.array(z.string()),
    safetyChanges: z.array(z.string()),
  })
  .meta({ id: 'ContentValidation' });
const RevisionSummary = z
  .object({
    type: z.enum(CONTENT_TYPES),
    key: z.string(),
    revision: z.number().int(),
    status: z.enum(REVISION_STATUSES),
    baseRevision: z.number().int().nullable(),
    authorId: z.string(),
    editors: z.array(z.string()),
    reviewerId: z.string().nullable(),
    submittedAt: z.iso.datetime().nullable(),
    publishedAt: z.iso.datetime().nullable(),
    errorCount: z.number().int(),
    safetyChanges: z.array(z.string()),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'ContentRevisionSummary' });
const RevisionView = RevisionSummary.extend({
  etag: z.string(),
  data: ContentData,
  reviewNote: z.string().nullable(),
  validation: Validation,
  events: z.array(
    z.object({
      at: z.iso.datetime(),
      by: z.string(),
      action: z.enum(REVISION_ACTIONS),
      note: z.string().nullable(),
    }),
  ),
}).meta({ id: 'ContentRevision' });
const DraftView = RevisionView.extend({
  derived: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe('Server-computed values (recipes: nutrition and diet/allergen flags)'),
}).meta({ id: 'ContentDraft' });
const LiveView = z
  .object({
    status: z.enum(['published', 'retired']),
    data: ContentData,
    source: z.enum(['import', 'cms']),
    revision: z.number().int().nullable(),
    updatedBy: z.string().nullable(),
    publishedAt: z.iso.datetime().nullable(),
    updatedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'ContentLive' });
const ItemView = z
  .object({
    type: z.enum(CONTENT_TYPES),
    key: z.string(),
    live: LiveView.nullable(),
    draft: RevisionView.nullable(),
    history: z.array(RevisionSummary),
  })
  .meta({ id: 'ContentItem' });
const OpenRevision = z
  .object({ revision: z.number().int(), status: z.enum(REVISION_STATUSES) })
  .nullable();
const ListView = z
  .object({
    items: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        status: z.enum(['published', 'retired']).nullable(),
        source: z.enum(['import', 'cms']).nullable(),
        revision: z.number().int().nullable(),
        updatedAt: z.iso.datetime().nullable(),
        openRevision: OpenRevision,
      }),
    ),
    total: z.number().int(),
    page: z.number().int(),
    limit: z.number().int(),
  })
  .meta({ id: 'ContentList' });
const QueueView = z
  .object({
    items: z.array(RevisionSummary.extend({ name: z.string(), reviewable: z.boolean() })),
    total: z.number().int(),
    page: z.number().int(),
    limit: z.number().int(),
  })
  .meta({ id: 'ContentQueue' });
const OverviewView = z
  .object({
    types: z.array(
      z.object({
        type: z.enum(CONTENT_TYPES),
        published: z.number().int(),
        retired: z.number().int(),
        drafts: z.number().int(),
        inReview: z.number().int(),
        rejected: z.number().int(),
        version: z.number().int(),
      }),
    ),
  })
  .meta({ id: 'ContentOverview' });
const DiffView = z
  .object({
    type: z.enum(CONTENT_TYPES),
    key: z.string(),
    from: z.union([z.literal('live'), z.literal('draft'), z.number().int()]),
    to: z.union([z.literal('live'), z.literal('draft'), z.number().int()]),
    changes: z.array(
      z.object({
        path: z.string(),
        op: z.enum(['added', 'removed', 'changed']),
        from: z.unknown().optional(),
        to: z.unknown().optional(),
      }),
    ),
  })
  .meta({ id: 'ContentDiff' });
const LegalList = z
  .object({
    documents: z.array(
      z.object({
        doc: z.enum(LEGAL_DOCS),
        version: z.string(),
        status: z.enum(['draft', 'in_force']),
        locales: z.array(z.enum(['en', 'hi'])),
      }),
    ),
    note: z.string(),
  })
  .meta({ id: 'LegalDocumentVersions' });

// ----- router ------------------------------------------------------------------------------

export interface CmsRouterDeps {
  cms: CmsService;
  adminGuard: AdminGuard;
}

const actorOf = (req: Request) => {
  const auth = authOf(req);
  return {
    id: auth.userId,
    role: auth.role,
    canPublish: hasPermission(auth.role, 'content:publish'),
  };
};

export function cmsRouter(deps: CmsRouterDeps): Router {
  const router = Router();
  const write = deps.adminGuard('content:write');
  const publish = deps.adminGuard('content:publish');
  const base = '/admin/content';

  router.get(base, ...write, async (_req, res) => {
    res.json(await deps.cms.overview());
  });
  router.get(`${base}/queue`, ...write, async (req, res) => {
    const { query } = validateRequest(req, { query: QueueQuery });
    res.json(await deps.cms.queue({ ...query, actorId: authOf(req).userId }));
  });
  router.get(`${base}/legal`, ...write, (_req, res) => {
    res.json(deps.cms.legalDocuments());
  });
  router.get(`${base}/legal/:doc`, ...write, (req, res) => {
    const { params, query } = validateRequest(req, { params: LegalParams, query: LegalQuery });
    res.json(deps.cms.legalDocument(params.doc, query.locale));
  });

  router.get(`${base}/:type`, ...write, async (req, res) => {
    const { params, query } = validateRequest(req, { params: TypeParams, query: ListQuery });
    res.json(await deps.cms.list(params.type, query));
  });
  router.post(`${base}/:type`, ...write, async (req, res) => {
    const { params, body } = validateRequest(req, { params: TypeParams, body: DataBody });
    const draft = await deps.cms.createNew(params.type, actorOf(req), body.data);
    res.status(201).set('ETag', draft.etag).json(draft);
  });
  router.get(`${base}/:type/:key`, ...write, async (req, res) => {
    const { params } = validateRequest(req, { params: ItemParams });
    const item = await deps.cms.item(params.type, params.key);
    if (item.draft) res.set('ETag', item.draft.etag);
    res.json(item);
  });
  router.get(`${base}/:type/:key/revisions/:revision`, ...write, async (req, res) => {
    const { params } = validateRequest(req, { params: RevisionParams });
    res.json(await deps.cms.revision(params.type, params.key, params.revision));
  });
  router.get(`${base}/:type/:key/diff`, ...write, async (req, res) => {
    const { params, query } = validateRequest(req, { params: ItemParams, query: DiffQuery });
    res.json(await deps.cms.diff(params.type, params.key, query.from, query.to));
  });

  router.post(`${base}/:type/:key/draft`, ...write, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: OptionalDataBody });
    const draft = await deps.cms.startEdit(params.type, params.key, actorOf(req), body.data);
    res.status(201).set('ETag', draft.etag).json(draft);
  });
  router.patch(`${base}/:type/:key/draft`, ...write, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: DataBody });
    const draft = await deps.cms.update(
      params.type,
      params.key,
      actorOf(req),
      req.get('If-Match'),
      body.data,
    );
    res.set('ETag', draft.etag).json(draft);
  });
  router.delete(`${base}/:type/:key/draft`, ...write, async (req, res) => {
    const { params } = validateRequest(req, { params: ItemParams });
    res.json(await deps.cms.withdraw(params.type, params.key, actorOf(req)));
  });
  router.post(`${base}/:type/:key/draft/submit`, ...write, async (req, res) => {
    const { params } = validateRequest(req, { params: ItemParams });
    const draft = await deps.cms.submit(params.type, params.key, actorOf(req), req.get('If-Match'));
    res.set('ETag', draft.etag).json(draft);
  });
  router.post(`${base}/:type/:key/draft/comments`, ...write, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: TextBody });
    const draft = await deps.cms.comment(params.type, params.key, actorOf(req), body.text);
    res.set('ETag', draft.etag).json(draft);
  });
  router.post(`${base}/:type/:key/draft/reject`, ...publish, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: RejectBody });
    const draft = await deps.cms.reject(
      params.type,
      params.key,
      actorOf(req),
      req.get('If-Match'),
      body.comment,
    );
    res.set('ETag', draft.etag).json(draft);
  });
  router.post(`${base}/:type/:key/draft/publish`, ...publish, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: PublishBody });
    res.json(
      await deps.cms.publish(
        params.type,
        params.key,
        actorOf(req),
        req.get('If-Match'),
        body.reviewNote,
      ),
    );
  });
  router.post(`${base}/:type/:key/retire`, ...publish, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: NoteBody });
    res.json(await deps.cms.retire(params.type, params.key, actorOf(req), body.note));
  });
  router.post(`${base}/:type/:key/restore`, ...publish, async (req, res) => {
    const { params, body } = validateRequest(req, { params: ItemParams, body: NoteBody });
    res.json(await deps.cms.restore(params.type, params.key, actorOf(req), body.note));
  });
  return router;
}

// ----- OpenAPI -----------------------------------------------------------------------------

export function registerCmsOpenApi(registry: ApiRegistry): void {
  const tags = ['Admin: content'];
  const security = [{ bearerAuth: [] }];
  const ok = (description: string, schema: z.ZodType) => ({ description, ...jsonContent(schema) });
  const common = {
    400: problemResponse('VALIDATION_FAILED'),
    401: problemResponse('Not signed in'),
    403: problemResponse('FORBIDDEN: missing content:write / content:publish'),
  };
  const notFound = problemResponse('NOT_FOUND');
  const conflict = problemResponse('CONFLICT');
  const precondition = {
    412: problemResponse('PRECONDITION_FAILED: the draft changed since it was read'),
    428: problemResponse('PRECONDITION_REQUIRED: send If-Match'),
  };
  const p = '/v1/admin/content';
  const typeItem = `${p}/{type}/{key}`;

  registry.registerPath({
    method: 'get',
    path: p,
    tags,
    security,
    summary: 'Counts per content type (live, retired, drafts, in review) and content versions',
    responses: { 200: ok('Overview', OverviewView), ...common },
  });
  registry.registerPath({
    method: 'get',
    path: `${p}/queue`,
    tags,
    security,
    summary: 'Revisions waiting: in review (default, oldest first), drafts or rejected',
    request: { query: QueueQuery },
    responses: { 200: ok('Queue', QueueView), ...common },
  });
  registry.registerPath({
    method: 'get',
    path: `${p}/legal`,
    tags,
    security,
    summary: 'Legal document versions (read-only: versioned in the repository)',
    responses: { 200: ok('Versions', LegalList), ...common },
  });
  registry.registerPath({
    method: 'get',
    path: `${p}/legal/{doc}`,
    tags,
    security,
    summary: 'One legal document (markdown), read-only',
    request: { params: LegalParams, query: LegalQuery },
    responses: {
      200: {
        description: 'Document',
        content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
      },
      ...common,
    },
  });
  registry.registerPath({
    method: 'get',
    path: `${p}/{type}`,
    tags,
    security,
    summary: 'Live items (status published|retired) or open revisions (draft|in_review|rejected)',
    request: { params: TypeParams, query: ListQuery },
    responses: { 200: ok('Items', ListView), ...common },
  });
  registry.registerPath({
    method: 'post',
    path: `${p}/{type}`,
    tags,
    security,
    summary: 'Start a draft for a new item (key = data.slug, or data.code for achievements)',
    request: { params: TypeParams, body: { required: true, ...jsonContent(DataBody) } },
    responses: { 201: ok('Draft (ETag header)', DraftView), ...common, 409: conflict },
  });
  registry.registerPath({
    method: 'get',
    path: typeItem,
    tags,
    security,
    summary: 'Live item in content format, its open draft (ETag header) and revision history',
    request: { params: ItemParams },
    responses: { 200: ok('Item', ItemView), ...common, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: `${typeItem}/revisions/{revision}`,
    tags,
    security,
    summary: 'One revision with its data, validation and events',
    request: { params: RevisionParams },
    responses: { 200: ok('Revision', RevisionView), ...common, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: `${typeItem}/diff`,
    tags,
    security,
    summary: 'Changes between two sides: "live" or a revision number (default live → open draft)',
    request: { params: ItemParams, query: DiffQuery },
    responses: { 200: ok('Diff', DiffView), ...common, 404: notFound },
  });
  registry.registerPath({
    method: 'post',
    path: `${typeItem}/draft`,
    tags,
    security,
    summary: 'Start editing: a draft copied from the live item (or with the given data)',
    request: { params: ItemParams, body: { required: false, ...jsonContent(OptionalDataBody) } },
    responses: {
      201: ok('Draft (ETag header)', DraftView),
      ...common,
      404: notFound,
      409: conflict,
    },
  });
  registry.registerPath({
    method: 'patch',
    path: `${typeItem}/draft`,
    tags,
    security,
    summary: 'Replace the draft data (re-validated; a rejected draft becomes a draft again)',
    request: {
      params: ItemParams,
      headers: IfMatch,
      body: { required: true, ...jsonContent(DataBody) },
    },
    responses: {
      200: ok('Draft', DraftView),
      ...common,
      404: notFound,
      409: conflict,
      ...precondition,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: `${typeItem}/draft`,
    tags,
    security,
    summary: 'Withdraw the open revision (its editors, or a publisher)',
    request: { params: ItemParams },
    responses: { 200: ok('Withdrawn revision', RevisionView), ...common, 404: notFound },
  });
  registry.registerPath({
    method: 'post',
    path: `${typeItem}/draft/submit`,
    tags,
    security,
    summary: 'Submit for review (must have no validation errors)',
    request: { params: ItemParams, headers: IfMatch },
    responses: {
      200: ok('In review', RevisionView),
      ...common,
      404: notFound,
      409: conflict,
      ...precondition,
    },
  });
  registry.registerPath({
    method: 'post',
    path: `${typeItem}/draft/comments`,
    tags,
    security,
    summary: 'Comment on the open revision',
    request: { params: ItemParams, body: { required: true, ...jsonContent(TextBody) } },
    responses: { 200: ok('Revision', RevisionView), ...common, 404: notFound },
  });
  registry.registerPath({
    method: 'post',
    path: `${typeItem}/draft/reject`,
    tags,
    security,
    summary: 'Reject a revision in review with a comment (content:publish)',
    request: {
      params: ItemParams,
      headers: IfMatch,
      body: { required: true, ...jsonContent(RejectBody) },
    },
    responses: {
      200: ok('Rejected', RevisionView),
      ...common,
      404: notFound,
      409: conflict,
      ...precondition,
    },
  });
  registry.registerPath({
    method: 'post',
    path: `${typeItem}/draft/publish`,
    tags,
    security,
    summary: 'Approve and publish (content:publish; not by an author or editor of the revision)',
    description:
      'Re-validates against the current library, writes the item live in a transaction, supersedes the previous published revision, bumps the content version, drops library caches and asks the website to revalidate the affected pages. A revision changing safety-relevant fields (allergens, diet type, Jain, flags, contraindications, impact; derived flags of affected recipes) needs a reviewNote.',
    request: {
      params: ItemParams,
      headers: IfMatch,
      body: { required: true, ...jsonContent(PublishBody) },
    },
    responses: {
      200: ok('Published revision', RevisionView),
      ...common,
      404: notFound,
      409: conflict,
      ...precondition,
    },
  });
  for (const [action, summary] of [
    ['retire', 'Retire a live item (hidden everywhere; plans and logs keep their snapshots)'],
    ['restore', 'Restore a retired item'],
  ] as const) {
    registry.registerPath({
      method: 'post',
      path: `${typeItem}/${action}`,
      tags,
      security,
      summary: `${summary} (content:publish)`,
      request: { params: ItemParams, body: { required: true, ...jsonContent(NoteBody) } },
      responses: { 200: ok('Item', ItemView), ...common, 404: notFound, 409: conflict },
    });
  }
}
