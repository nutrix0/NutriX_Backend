import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { idempotent } from '../../core/http/idempotency.js';
import { resolveLocale } from '../../core/http/locale.js';
import { validateRequest } from '../../core/http/validate.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import type { ExerciseLibrary } from './exercise-library.js';
import type { TrainingContextService } from './training-context.js';
import type { WorkoutPlanService } from './workout-plan.service.js';
import type { WorkoutScheduleService } from './workout-schedule.service.js';
import type { WorkoutSessionService } from './workout-session.service.js';
import {
  AlternativesResponse,
  CalendarQuery,
  CalendarResponse,
  CreatePlanRequest,
  ExerciseDetailSchema,
  ExerciseHistoryResponse,
  ExerciseRefParams,
  ExerciseSearchQuery,
  ExerciseSearchResponse,
  HistoryQuery,
  IdParams,
  PlanIdParams,
  PlanItemParams,
  PlanListQuery,
  PlanListResponse,
  PlanSchema,
  RecordsResponse,
  SessionDetailSchema,
  SessionListQuery,
  SessionListResponse,
  SuggestionsResponse,
  SwapRequest,
  SyncRequest,
  SyncResponse,
  TodayResponse,
  UpdatePlanRequest,
  UserExerciseDetailSchema,
  VolumeQuery,
  VolumeResponse,
} from './workout.schemas.js';

export interface WorkoutRouterDeps {
  library: ExerciseLibrary;
  plans: WorkoutPlanService;
  sessions: WorkoutSessionService;
  schedule: WorkoutScheduleService;
  context: TrainingContextService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  idempotency?: RequestHandler;
  /** Runs after a sync (badge evaluation); must not throw. */
  afterSync?: (userId: string) => Promise<unknown>;
}

/** Content pages (SEO) can be cached by browsers and the CDN. */
const publicCache: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'public, max-age=300, s-maxage=3600');
  next();
};

export function workoutRouter(deps: WorkoutRouterDeps): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const idem =
    deps.idempotency ?? idempotent({ userOf: (req) => (req.auth ? req.auth.userId : undefined) });
  const syncLimit = deps.limiter('workout-sync', { limit: 30, windowMs: 60_000 });
  const writeLimit = deps.limiter('workout-plan-write', { limit: 60, windowMs: 60_000 });

  // ----- Public exercise pages -----
  router.get('/public/exercises', publicCache, async (req, res) => {
    const { query } = validateRequest(req, { query: ExerciseSearchQuery });
    res.json(
      await deps.library.search({ ...query, suitableOnly: false }, null, resolveLocale(req)),
    );
  });
  router.get('/public/exercises/:idOrSlug', publicCache, async (req, res) => {
    const { params } = validateRequest(req, { params: ExerciseRefParams });
    const doc = await deps.library.require(params.idOrSlug);
    res.json(await deps.library.detail(doc, resolveLocale(req)));
  });

  // ----- Exercises (signed in: with safety flags) -----
  router.get('/exercises', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: ExerciseSearchQuery });
    const ctx = await deps.context.maybeForUser(authOf(req).userId);
    res.json(await deps.library.search(query, ctx?.filter ?? null, resolveLocale(req)));
  });
  router.get('/exercises/:idOrSlug', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: ExerciseRefParams });
    const locale = resolveLocale(req);
    const doc = await deps.library.require(params.idOrSlug);
    const ctx = await deps.context.maybeForUser(authOf(req).userId);
    const fit = ctx ? deps.library.fit(doc, ctx.filter) : null;
    res.json({
      ...(await deps.library.detail(doc, locale)),
      safeForUser: fit?.safeForUser ?? null,
      fitsSetup: fit?.fitsSetup ?? null,
      reasons: fit?.reasons ?? [],
    });
  });
  router.get('/exercises/:idOrSlug/history', ...auth, async (req, res) => {
    const { params, query } = validateRequest(req, {
      params: ExerciseRefParams,
      query: HistoryQuery,
    });
    res.json(
      await deps.sessions.exerciseHistory(
        authOf(req).userId,
        params.idOrSlug,
        query.limit,
        resolveLocale(req),
      ),
    );
  });

  // ----- Plans -----
  router.get('/workout-plans/active', ...auth, async (req, res) => {
    const plan = await deps.plans.active(authOf(req).userId, resolveLocale(req));
    res.set('ETag', plan.etag).json(plan);
  });
  router.get('/workout-plans', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: PlanListQuery });
    res.json(await deps.plans.list(authOf(req).userId, query, resolveLocale(req)));
  });
  router.post('/workout-plans/from-template', ...auth, writeLimit, async (req, res) => {
    const plan = await deps.plans.createFromTemplate(authOf(req).userId, resolveLocale(req));
    res.status(201).set('ETag', plan.etag).json(plan);
  });
  router.post('/workout-plans', ...auth, writeLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: CreatePlanRequest });
    const { activate, ...input } = body;
    const plan = await deps.plans.createCustom(
      authOf(req).userId,
      input,
      activate,
      resolveLocale(req),
    );
    res.status(201).set('ETag', plan.etag).json(plan);
  });
  router.get('/workout-plans/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: PlanIdParams });
    const plan = await deps.plans.get(authOf(req).userId, params.id, resolveLocale(req));
    res.set('ETag', plan.etag).json(plan);
  });
  router.patch('/workout-plans/:id', ...auth, writeLimit, async (req, res) => {
    const { params, body } = validateRequest(req, {
      params: PlanIdParams,
      body: UpdatePlanRequest,
    });
    const plan = await deps.plans.update(
      authOf(req).userId,
      params.id,
      req.get('If-Match'),
      body,
      resolveLocale(req),
    );
    res.set('ETag', plan.etag).json(plan);
  });
  router.post('/workout-plans/:id/activate', ...auth, writeLimit, async (req, res) => {
    const { params } = validateRequest(req, { params: PlanIdParams });
    const plan = await deps.plans.activate(authOf(req).userId, params.id, resolveLocale(req));
    res.set('ETag', plan.etag).json(plan);
  });
  router.delete('/workout-plans/:id', ...auth, writeLimit, async (req, res) => {
    const { params } = validateRequest(req, { params: PlanIdParams });
    await deps.plans.remove(authOf(req).userId, params.id);
    res.status(204).end();
  });
  router.get('/workout-plans/:id/items/:itemId/alternatives', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: PlanItemParams });
    res.json(
      await deps.plans.alternatives(
        authOf(req).userId,
        params.id,
        params.itemId,
        resolveLocale(req),
      ),
    );
  });
  router.post('/workout-plans/:id/items/:itemId/swap', ...auth, writeLimit, async (req, res) => {
    const { params, body } = validateRequest(req, { params: PlanItemParams, body: SwapRequest });
    const plan = await deps.plans.swap(
      authOf(req).userId,
      params.id,
      params.itemId,
      body.exerciseId,
      req.get('If-Match'),
      resolveLocale(req),
    );
    res.set('ETag', plan.etag).json(plan);
  });

  // ----- Today, calendar, suggestions, volume -----
  router.get('/workouts/today', ...auth, async (req, res) => {
    res.json(await deps.schedule.today(authOf(req).userId, resolveLocale(req)));
  });
  router.get('/workouts/calendar', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: CalendarQuery });
    res.json(
      await deps.schedule.calendar(authOf(req).userId, query.from, query.to, resolveLocale(req)),
    );
  });
  router.get('/workouts/overload-suggestions', ...auth, async (req, res) => {
    res.json(await deps.schedule.overloadSuggestions(authOf(req).userId, resolveLocale(req)));
  });
  router.get('/workouts/volume', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: VolumeQuery });
    res.json(await deps.sessions.weeklyVolume(authOf(req).userId, query.weeks));
  });

  // ----- Sessions -----
  router.post('/workout-sessions/sync', ...auth, syncLimit, idem, async (req, res) => {
    const { body } = validateRequest(req, { body: SyncRequest });
    const userId = authOf(req).userId;
    const result = await deps.sessions.sync(userId, body.sessions, resolveLocale(req));
    await deps.afterSync?.(userId);
    res.json(result);
  });
  router.get('/workout-sessions', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: SessionListQuery });
    res.json(await deps.sessions.list(authOf(req).userId, query));
  });
  router.get('/workout-sessions/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    res.json(await deps.sessions.get(authOf(req).userId, params.id, resolveLocale(req)));
  });
  router.delete('/workout-sessions/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    await deps.sessions.remove(authOf(req).userId, params.id, resolveLocale(req));
    res.status(204).end();
  });
  router.get('/personal-records', ...auth, async (req, res) => {
    res.json(await deps.sessions.personalRecords(authOf(req).userId, resolveLocale(req)));
  });

  return router;
}

export function registerWorkoutOpenApi(registry: ApiRegistry): void {
  const unauthorized = problemResponse('Not signed in');
  const notFound = problemResponse('NOT_FOUND');
  const invalid = problemResponse('VALIDATION_FAILED');
  const planInvalid = problemResponse(
    'PLAN_INVALID: breaks safety or structure rules (see errors[].code)',
  );
  const onboarding = problemResponse('ONBOARDING_INCOMPLETE');
  const noPlan = problemResponse('NO_ACTIVE_PLAN');
  const ok = (description: string, schema: Parameters<typeof jsonContent>[0]) => ({
    description,
    ...jsonContent(schema),
  });
  const ifMatch = z.object({
    'If-Match': z.string().optional().describe('ETag from the last read of the plan'),
  });
  const ifMatchRequired = z.object({
    'If-Match': z.string().describe('ETag from the last read of the plan'),
  });

  // Exercises
  registry.registerPath({
    method: 'get',
    path: '/v1/public/exercises',
    tags: ['Exercises'],
    summary: 'Search the exercise library (public, cacheable)',
    request: { query: ExerciseSearchQuery },
    responses: { 200: ok('Exercises', ExerciseSearchResponse), 400: invalid },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/public/exercises/{idOrSlug}',
    tags: ['Exercises'],
    summary: 'Exercise detail (public, cacheable)',
    request: { params: ExerciseRefParams },
    responses: { 200: ok('Exercise', ExerciseDetailSchema), 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/exercises',
    tags: ['Exercises'],
    security: secured,
    summary: 'Search exercises with safeForUser / fitsSetup flags for the signed-in user',
    request: { query: ExerciseSearchQuery },
    responses: { 200: ok('Exercises', ExerciseSearchResponse), 400: invalid, 401: unauthorized },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/exercises/{idOrSlug}',
    tags: ['Exercises'],
    security: secured,
    summary: 'Exercise detail, alternatives and whether it suits the user',
    request: { params: ExerciseRefParams },
    responses: { 200: ok('Exercise', UserExerciseDetailSchema), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/exercises/{idOrSlug}/history',
    tags: ['Exercises'],
    security: secured,
    summary: 'Your sets of this exercise over time, with e1RM and records',
    request: { params: ExerciseRefParams, query: HistoryQuery },
    responses: { 200: ok('History', ExerciseHistoryResponse), 401: unauthorized, 404: notFound },
  });

  // Plans
  const plans = ['Workout plans'];
  registry.registerPath({
    method: 'get',
    path: '/v1/workout-plans/active',
    tags: plans,
    security: secured,
    summary: 'Active plan with live validation against your profile (ETag header)',
    responses: { 200: ok('Active plan', PlanSchema), 401: unauthorized, 404: noPlan },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workout-plans',
    tags: plans,
    security: secured,
    summary: 'Your plans, newest first',
    request: { query: PlanListQuery },
    responses: { 200: ok('Plans', PlanListResponse), 400: invalid, 401: unauthorized },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/workout-plans/from-template',
    tags: plans,
    security: secured,
    summary: 'Build a deterministic plan from your profile and make it active',
    responses: {
      201: ok('New active plan', PlanSchema),
      401: unauthorized,
      409: onboarding,
      503: problemResponse('Exercise library not ready'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/workout-plans',
    tags: plans,
    security: secured,
    summary: 'Create a custom plan (same safety validation as generated plans)',
    request: { body: { required: true, ...jsonContent(CreatePlanRequest) } },
    responses: {
      201: ok('Created', PlanSchema),
      400: invalid,
      401: unauthorized,
      409: onboarding,
      422: planInvalid,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workout-plans/{id}',
    tags: plans,
    security: secured,
    summary: 'Plan detail (ETag header)',
    request: { params: PlanIdParams },
    responses: { 200: ok('Plan', PlanSchema), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'patch',
    path: '/v1/workout-plans/{id}',
    tags: plans,
    security: secured,
    summary: 'Edit a plan (If-Match required); warnings come back in validation',
    request: {
      params: PlanIdParams,
      headers: ifMatchRequired,
      body: { required: true, ...jsonContent(UpdatePlanRequest) },
    },
    responses: {
      200: ok('Updated', PlanSchema),
      400: invalid,
      401: unauthorized,
      404: notFound,
      409: problemResponse('Archived plan'),
      412: problemResponse('PRECONDITION_FAILED: plan changed since it was read'),
      422: planInvalid,
      428: problemResponse('PRECONDITION_REQUIRED: If-Match missing'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/workout-plans/{id}/activate',
    tags: plans,
    security: secured,
    summary: 'Make a plan active (the previous one is archived); restarts week 1',
    request: { params: PlanIdParams },
    responses: {
      200: ok('Active plan', PlanSchema),
      401: unauthorized,
      404: notFound,
      422: planInvalid,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/workout-plans/{id}',
    tags: plans,
    security: secured,
    summary: 'Delete a draft or archived plan',
    request: { params: PlanIdParams },
    responses: {
      204: { description: 'Deleted' },
      401: unauthorized,
      404: notFound,
      409: problemResponse('Plan is active'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workout-plans/{id}/items/{itemId}/alternatives',
    tags: plans,
    security: secured,
    summary: 'Safe alternatives for a plan item, best match first',
    request: { params: PlanItemParams },
    responses: { 200: ok('Alternatives', AlternativesResponse), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/workout-plans/{id}/items/{itemId}/swap',
    tags: plans,
    security: secured,
    summary: 'Swap the exercise of a plan item',
    request: {
      params: PlanItemParams,
      headers: ifMatch,
      body: { required: true, ...jsonContent(SwapRequest) },
    },
    responses: {
      200: ok('Updated plan', PlanSchema),
      400: invalid,
      401: unauthorized,
      404: notFound,
      412: problemResponse('PRECONDITION_FAILED'),
      422: planInvalid,
    },
  });

  // Workouts
  const workouts = ['Workouts'];
  registry.registerPath({
    method: 'get',
    path: '/v1/workouts/today',
    tags: workouts,
    security: secured,
    summary: "Today's workout (your time zone), last performance and next-session targets",
    responses: { 200: ok('Today', TodayResponse), 401: unauthorized, 404: noPlan },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workouts/calendar',
    tags: workouts,
    security: secured,
    summary: 'Scheduled and logged workouts per date (at most 92 days)',
    request: { query: CalendarQuery },
    responses: { 200: ok('Calendar', CalendarResponse), 400: invalid, 401: unauthorized },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workouts/overload-suggestions',
    tags: workouts,
    security: secured,
    summary: 'Deterministic next-session targets for every exercise in the active plan',
    responses: { 200: ok('Suggestions', SuggestionsResponse), 401: unauthorized, 404: noPlan },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workouts/volume',
    tags: workouts,
    security: secured,
    summary: 'Weekly hard sets per muscle compared with your target range',
    request: { query: VolumeQuery },
    responses: { 200: ok('Volume', VolumeResponse), 400: invalid, 401: unauthorized },
  });

  // Sessions
  const sessions = ['Workout sessions'];
  registry.registerPath({
    method: 'post',
    path: '/v1/workout-sessions/sync',
    tags: sessions,
    security: secured,
    summary: 'Upload offline sessions (idempotent per clientId; later device edits win)',
    request: {
      headers: z.object({
        'Idempotency-Key': z
          .string()
          .min(8)
          .max(100)
          .describe('Retries with the same key replay the first response'),
      }),
      body: { required: true, ...jsonContent(SyncRequest) },
    },
    responses: {
      200: ok('Per-session results and any new personal records', SyncResponse),
      400: problemResponse('VALIDATION_FAILED or IDEMPOTENCY_KEY_REQUIRED'),
      401: unauthorized,
      409: problemResponse('IDEMPOTENCY_IN_PROGRESS'),
      422: problemResponse('IDEMPOTENCY_KEY_REUSED'),
      429: problemResponse('RATE_LIMITED'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workout-sessions',
    tags: sessions,
    security: secured,
    summary: 'Logged sessions, newest first',
    request: { query: SessionListQuery },
    responses: { 200: ok('Sessions', SessionListResponse), 400: invalid, 401: unauthorized },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/workout-sessions/{id}',
    tags: sessions,
    security: secured,
    summary: 'Session detail with every set',
    request: { params: IdParams },
    responses: { 200: ok('Session', SessionDetailSchema), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/workout-sessions/{id}',
    tags: sessions,
    security: secured,
    summary: 'Delete a session (records are recalculated)',
    request: { params: IdParams },
    responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/personal-records',
    tags: sessions,
    security: secured,
    summary: 'Current personal records per exercise',
    responses: { 200: ok('Records', RecordsResponse), 401: unauthorized },
  });
}
