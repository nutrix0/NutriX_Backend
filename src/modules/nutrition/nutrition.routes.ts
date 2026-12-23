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
import type { DietContextService } from './diet-context.js';
import type { FoodLogService } from './food-log.service.js';
import type { MealPlanService } from './meal-plan.service.js';
import { FULL_DISPLAY, type NutritionLibrary } from './nutrition-library.js';
import {
  EntryIdParams,
  FoodDetailSchema,
  FoodRefParams,
  FoodSearchQuery,
  FoodSearchResponse,
  LogPlannedMealRequest,
  MealAlternativesResponse,
  MealItemParams,
  MealPlanDayParams,
  MealPlanDaySchema,
  MealPlanIdParams,
  MealPlanListQuery,
  MealPlanListResponse,
  MealPlanSchema,
  MealPortionRequest,
  MealSwapRequest,
  NutritionDayQuery,
  NutritionDaySchema,
  NutritionHistoryQuery,
  NutritionHistoryResponse,
  NutritionSyncRequest,
  NutritionSyncResponse,
  RecentFoodsResponse,
  ShoppingListQuery,
  ShoppingListResponse,
  UserFoodDetailSchema,
} from './nutrition.schemas.js';

const RecipeListQuery = FoodSearchQuery.omit({ kind: true, category: true, suitableOnly: true });

export interface NutritionRouterDeps {
  library: NutritionLibrary;
  plans: MealPlanService;
  logs: FoodLogService;
  context: DietContextService;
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

export function nutritionRouter(deps: NutritionRouterDeps): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const idem =
    deps.idempotency ?? idempotent({ userOf: (req) => (req.auth ? req.auth.userId : undefined) });
  const syncLimit = deps.limiter('nutrition-sync', { limit: 60, windowMs: 60_000 });
  const writeLimit = deps.limiter('meal-plan-write', { limit: 60, windowMs: 60_000 });

  // ----- Public food and recipe pages -----
  router.get('/public/foods', publicCache, async (req, res) => {
    const { query } = validateRequest(req, { query: FoodSearchQuery });
    res.json(
      await deps.library.search({ ...query, suitableOnly: false }, null, resolveLocale(req)),
    );
  });
  router.get('/public/foods/:idOrSlug', publicCache, async (req, res) => {
    const { params } = validateRequest(req, { params: FoodRefParams });
    const item = await deps.library.require(params.idOrSlug, 'food');
    res.json(await deps.library.detail(item, resolveLocale(req)));
  });
  router.get('/public/recipes', publicCache, async (req, res) => {
    const { query } = validateRequest(req, { query: RecipeListQuery });
    res.json(
      await deps.library.search(
        { ...query, kind: 'recipe', suitableOnly: false },
        null,
        resolveLocale(req),
      ),
    );
  });
  router.get('/public/recipes/:idOrSlug', publicCache, async (req, res) => {
    const { params } = validateRequest(req, { params: FoodRefParams });
    const item = await deps.library.require(params.idOrSlug, 'recipe');
    res.json(await deps.library.detail(item, resolveLocale(req)));
  });

  // ----- Library (signed in: with safety flags and display rules) -----
  router.get('/foods', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: FoodSearchQuery });
    const ctx = await deps.context.maybeForUser(authOf(req).userId);
    res.json(
      await deps.library.search(
        query,
        ctx?.profile ?? null,
        resolveLocale(req),
        ctx?.display ?? FULL_DISPLAY,
      ),
    );
  });
  router.get('/foods/:idOrSlug', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: FoodRefParams });
    const locale = resolveLocale(req);
    const item = await deps.library.require(params.idOrSlug);
    const ctx = await deps.context.maybeForUser(authOf(req).userId);
    const display = ctx?.display ?? FULL_DISPLAY;
    const reasons = ctx ? deps.library.reasons(item, ctx.profile, locale) : [];
    res.json({
      ...(await deps.library.detail(item, locale, display)),
      safeForUser: ctx ? reasons.length === 0 : null,
      reasons,
      display,
    });
  });

  // ----- Meal plans -----
  router.get('/meal-plans/current', ...auth, async (req, res) => {
    const plan = await deps.plans.current(authOf(req).userId, resolveLocale(req));
    res.set('ETag', plan.etag).json(plan);
  });
  router.post('/meal-plans/regenerate', ...auth, writeLimit, async (req, res) => {
    const plan = await deps.plans.regenerate(authOf(req).userId, resolveLocale(req));
    res.status(201).set('ETag', plan.etag).json(plan);
  });
  router.get('/meal-plans', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: MealPlanListQuery });
    res.json(await deps.plans.list(authOf(req).userId, query));
  });
  router.get('/meal-plans/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: MealPlanIdParams });
    const plan = await deps.plans.get(authOf(req).userId, params.id, resolveLocale(req));
    res.set('ETag', plan.etag).json(plan);
  });
  router.get('/meal-plans/:id/days/:date', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: MealPlanDayParams });
    const day = await deps.plans.day(
      authOf(req).userId,
      params.id,
      params.date,
      resolveLocale(req),
    );
    res.set('ETag', day.etag).json(day);
  });
  router.get('/meal-plans/:id/shopping-list', ...auth, async (req, res) => {
    const { params, query } = validateRequest(req, {
      params: MealPlanIdParams,
      query: ShoppingListQuery,
    });
    res.json(
      await deps.plans.shoppingList(authOf(req).userId, params.id, query, resolveLocale(req)),
    );
  });
  const itemPath = '/meal-plans/:id/days/:date/meals/:slot/items/:index';
  router.get(`${itemPath}/alternatives`, ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: MealItemParams });
    res.json(
      await deps.plans.alternatives(
        authOf(req).userId,
        params.id,
        { localDate: params.date, slot: params.slot, itemIndex: params.index },
        resolveLocale(req),
      ),
    );
  });
  router.post(`${itemPath}/swap`, ...auth, writeLimit, async (req, res) => {
    const { params, body } = validateRequest(req, {
      params: MealItemParams,
      body: MealSwapRequest,
    });
    const plan = await deps.plans.swap(
      authOf(req).userId,
      params.id,
      { localDate: params.date, slot: params.slot, itemIndex: params.index },
      body.itemId,
      req.get('If-Match'),
      resolveLocale(req),
    );
    res.set('ETag', plan.etag).json(plan);
  });
  router.patch(itemPath, ...auth, writeLimit, async (req, res) => {
    const { params, body } = validateRequest(req, {
      params: MealItemParams,
      body: MealPortionRequest,
    });
    const plan = await deps.plans.portion(
      authOf(req).userId,
      params.id,
      { localDate: params.date, slot: params.slot, itemIndex: params.index },
      body,
      req.get('If-Match'),
      resolveLocale(req),
    );
    res.set('ETag', plan.etag).json(plan);
  });

  // ----- Logging -----
  router.post('/nutrition/sync', ...auth, syncLimit, idem, async (req, res) => {
    const { body } = validateRequest(req, { body: NutritionSyncRequest });
    const userId = authOf(req).userId;
    const result = await deps.logs.sync(userId, body, resolveLocale(req));
    await deps.afterSync?.(userId);
    res.json(result);
  });
  router.get('/nutrition/day', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: NutritionDayQuery });
    res.json(await deps.logs.day(authOf(req).userId, query.date, resolveLocale(req)));
  });
  router.post('/nutrition/log-planned-meal', ...auth, syncLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: LogPlannedMealRequest });
    res.json(await deps.logs.logPlannedMeal(authOf(req).userId, body, resolveLocale(req)));
  });
  router.get('/nutrition/recent', ...auth, async (req, res) => {
    res.json(await deps.logs.recent(authOf(req).userId, resolveLocale(req)));
  });
  router.get('/nutrition/history', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: NutritionHistoryQuery });
    res.json(await deps.logs.history(authOf(req).userId, query.from, query.to));
  });
  router.delete('/nutrition/entries/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: EntryIdParams });
    await deps.logs.remove(authOf(req).userId, params.id);
    res.status(204).end();
  });
  router.delete('/nutrition/water/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: EntryIdParams });
    await deps.logs.removeWater(authOf(req).userId, params.id);
    res.status(204).end();
  });

  return router;
}

export function registerNutritionOpenApi(registry: ApiRegistry): void {
  const unauthorized = problemResponse('Not signed in');
  const notFound = problemResponse('NOT_FOUND');
  const invalid = problemResponse('VALIDATION_FAILED');
  const onboarding = problemResponse('ONBOARDING_INCOMPLETE');
  const planInvalid = problemResponse(
    'MEAL_PLAN_INVALID: breaks a safety rule (see errors[].code)',
  );
  const ok = (description: string, schema: Parameters<typeof jsonContent>[0]) => ({
    description,
    ...jsonContent(schema),
  });
  const ifMatch = z.object({
    'If-Match': z.string().describe('ETag from the last read of the meal plan'),
  });
  const editResponses = {
    200: ok('Updated plan', MealPlanSchema),
    400: invalid,
    401: unauthorized,
    404: notFound,
    409: problemResponse('Plan is archived'),
    412: problemResponse('PRECONDITION_FAILED: plan changed since it was read'),
    422: planInvalid,
    428: problemResponse('PRECONDITION_REQUIRED: If-Match missing'),
  };

  const foods = ['Foods'];
  registry.registerPath({
    method: 'get',
    path: '/v1/public/foods',
    tags: foods,
    summary: 'Search foods and recipes (public, cacheable; Hinglish and Hindi names work)',
    request: { query: FoodSearchQuery },
    responses: { 200: ok('Foods and recipes', FoodSearchResponse), 400: invalid },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/public/foods/{idOrSlug}',
    tags: foods,
    summary: 'Food nutrition page (public, cacheable)',
    request: { params: FoodRefParams },
    responses: { 200: ok('Food', FoodDetailSchema), 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/public/recipes',
    tags: foods,
    summary: 'List or search recipes (public, cacheable; paginate with cursor)',
    request: { query: RecipeListQuery },
    responses: { 200: ok('Recipes', FoodSearchResponse), 400: invalid },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/public/recipes/{idOrSlug}',
    tags: foods,
    summary: 'Recipe page with ingredients, method and computed nutrition (public, cacheable)',
    request: { params: FoodRefParams },
    responses: { 200: ok('Recipe', FoodDetailSchema), 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/foods',
    tags: foods,
    security: secured,
    summary:
      'Search foods and recipes with safeForUser flags (diet, allergies, restrictions, screening)',
    request: { query: FoodSearchQuery },
    responses: {
      200: ok('Foods and recipes', FoodSearchResponse),
      400: invalid,
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/foods/{idOrSlug}',
    tags: foods,
    security: secured,
    summary: 'Food or recipe detail and whether it suits you',
    request: { params: FoodRefParams },
    responses: {
      200: ok('Food or recipe', UserFoodDetailSchema),
      401: unauthorized,
      404: notFound,
    },
  });

  const plans = ['Meal plans'];
  registry.registerPath({
    method: 'get',
    path: '/v1/meal-plans/current',
    tags: plans,
    security: secured,
    summary: "This week's meal plan (built on first use each week, in your time zone; ETag header)",
    responses: {
      200: ok('Meal plan', MealPlanSchema),
      401: unauthorized,
      409: onboarding,
      503: problemResponse('Food library not ready'),
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/meal-plans/regenerate',
    tags: plans,
    security: secured,
    summary: 'Build a fresh plan for this week (different dishes, same rules)',
    responses: { 201: ok('New active plan', MealPlanSchema), 401: unauthorized, 409: onboarding },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/meal-plans',
    tags: plans,
    security: secured,
    summary: 'Your meal plans, newest first',
    request: { query: MealPlanListQuery },
    responses: { 200: ok('Plans', MealPlanListResponse), 400: invalid, 401: unauthorized },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/meal-plans/{id}',
    tags: plans,
    security: secured,
    summary: 'Meal plan with live validation (ETag header)',
    request: { params: MealPlanIdParams },
    responses: { 200: ok('Meal plan', MealPlanSchema), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/meal-plans/{id}/days/{date}',
    tags: plans,
    security: secured,
    summary: 'One day of a meal plan',
    request: { params: MealPlanDayParams },
    responses: { 200: ok('Day', MealPlanDaySchema), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/meal-plans/{id}/shopping-list',
    tags: plans,
    security: secured,
    summary: 'Raw ingredients for the plan (or a date range), grouped by category',
    request: { params: MealPlanIdParams, query: ShoppingListQuery },
    responses: { 200: ok('Shopping list', ShoppingListResponse), 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/meal-plans/{id}/days/{date}/meals/{slot}/items/{index}/alternatives',
    tags: plans,
    security: secured,
    summary: 'Swap candidates with similar energy (±10%) and protein, best first',
    request: { params: MealItemParams },
    responses: {
      200: ok('Alternatives', MealAlternativesResponse),
      401: unauthorized,
      404: notFound,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/meal-plans/{id}/days/{date}/meals/{slot}/items/{index}/swap',
    tags: plans,
    security: secured,
    summary: 'Replace an item with one of its alternatives (If-Match required)',
    request: {
      params: MealItemParams,
      headers: ifMatch,
      body: { required: true, ...jsonContent(MealSwapRequest) },
    },
    responses: editResponses,
  });
  registry.registerPath({
    method: 'patch',
    path: '/v1/meal-plans/{id}/days/{date}/meals/{slot}/items/{index}',
    tags: plans,
    security: secured,
    summary: 'Change the portion of an item (If-Match required)',
    request: {
      params: MealItemParams,
      headers: ifMatch,
      body: { required: true, ...jsonContent(MealPortionRequest) },
    },
    responses: editResponses,
  });

  const logs = ['Food logging'];
  registry.registerPath({
    method: 'post',
    path: '/v1/nutrition/sync',
    tags: logs,
    security: secured,
    summary: 'Offline upload of food and water entries (Idempotency-Key required)',
    description:
      'Upserts by clientId (ULID); the later clientUpdatedAt wins; `deleted: true` is a tombstone. Nutrients of library items are recomputed by the server from itemId + servingKey + quantity.',
    request: {
      headers: z.object({
        'Idempotency-Key': z.string().describe('8–100 chars [A-Za-z0-9_-], one per upload attempt'),
      }),
      body: { required: true, ...jsonContent(NutritionSyncRequest) },
    },
    responses: {
      200: ok('Per-entry results', NutritionSyncResponse),
      400: problemResponse('VALIDATION_FAILED or IDEMPOTENCY_KEY_REQUIRED'),
      401: unauthorized,
      409: problemResponse('IDEMPOTENCY_IN_PROGRESS'),
      422: problemResponse('IDEMPOTENCY_KEY_REUSED'),
      429: problemResponse('RATE_LIMITED'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/nutrition/day',
    tags: logs,
    security: secured,
    summary:
      'One day: entries by meal, totals ± uncertainty, progress vs targets, water and planned meals',
    request: { query: NutritionDayQuery },
    responses: {
      200: ok('Day', NutritionDaySchema),
      400: invalid,
      401: unauthorized,
      409: onboarding,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/nutrition/log-planned-meal',
    tags: logs,
    security: secured,
    summary: '"Ate as planned": logs every item of a planned meal (idempotent by clientId)',
    request: { body: { required: true, ...jsonContent(LogPlannedMealRequest) } },
    responses: {
      200: ok('Per-entry results', NutritionSyncResponse),
      400: invalid,
      401: unauthorized,
      404: notFound,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/nutrition/recent',
    tags: logs,
    security: secured,
    summary: 'Items you log most often (last 60 days)',
    responses: { 200: ok('Recent items', RecentFoodsResponse), 401: unauthorized },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/nutrition/history',
    tags: logs,
    security: secured,
    summary: 'Daily totals and water for a date range (at most 92 days)',
    request: { query: NutritionHistoryQuery },
    responses: { 200: ok('History', NutritionHistoryResponse), 400: invalid, 401: unauthorized },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/nutrition/entries/{id}',
    tags: logs,
    security: secured,
    summary: 'Delete a food entry (kept as a tombstone for offline sync)',
    request: { params: EntryIdParams },
    responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/nutrition/water/{id}',
    tags: logs,
    security: secured,
    summary: 'Delete a water entry',
    request: { params: EntryIdParams },
    responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
  });
}
