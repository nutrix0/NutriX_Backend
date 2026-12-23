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
import type { DashboardService } from './dashboard.service.js';
import type { NotificationService } from './notification.service.js';
import type { WeeklyReportService } from './progress-jobs.js';
import type { ProgressLogService } from './progress-log.service.js';
import {
  BadgesResponse,
  BodyMetricListResponse,
  DashboardSchema,
  ExportQuery,
  IdParams,
  InboxQuery,
  InboxResponse,
  PreferencesPatch,
  PreferencesSchema,
  ProgressSyncRequest,
  ProgressSyncResponse,
  PushTokenDeleteRequest,
  PushTokenRequest,
  RangeQuery,
  ReportPdfQuery,
  SleepListResponse,
  StepListResponse,
  StreaksSchema,
  SummaryQuery,
  SummarySchema,
  UnreadResponse,
  WeeklyReportListResponse,
  WeeklyReportParams,
  WeeklyReportSchema,
} from './progress.schemas.js';
import type { ProgressService } from './progress.service.js';
import { renderReportPdf } from './report-pdf.js';

export interface ProgressRouterDeps {
  logs: ProgressLogService;
  progress: ProgressService;
  notifications: NotificationService;
  weeklyReports: WeeklyReportService;
  dashboard: DashboardService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  idempotency?: RequestHandler;
}

const DEFAULT_LIST_DAYS = 90;

export function progressRouter(deps: ProgressRouterDeps): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const idem =
    deps.idempotency ?? idempotent({ userOf: (req) => (req.auth ? req.auth.userId : undefined) });
  const syncLimit = deps.limiter('progress-sync', { limit: 60, windowMs: 60_000 });
  const exportLimit = deps.limiter('progress-export', { limit: 10, windowMs: 3_600_000 });
  const tokenLimit = deps.limiter('push-token', { limit: 20, windowMs: 3_600_000 });

  const range = async (
    userId: string,
    q: { from?: string | undefined; to?: string | undefined },
  ) => {
    const def = await deps.logs.defaultRange(userId, DEFAULT_LIST_DAYS);
    return { from: q.from ?? def.from, to: q.to ?? def.to };
  };

  // ----- Logs -----
  router.post('/progress/sync', ...auth, syncLimit, idem, async (req, res) => {
    const { body } = validateRequest(req, { body: ProgressSyncRequest });
    const userId = authOf(req).userId;
    const result = await deps.logs.sync(userId, body);
    const newBadges = await deps.progress.evaluateQuietly(userId);
    res.json({ ...result, newBadges });
  });
  router.get('/progress/body-metrics', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: RangeQuery });
    const userId = authOf(req).userId;
    const r = await range(userId, query);
    res.json(await deps.logs.listBodyMetrics(userId, r.from, r.to));
  });
  router.delete('/progress/body-metrics/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    await deps.logs.removeBodyMetric(authOf(req).userId, params.id);
    res.status(204).end();
  });
  router.get('/progress/sleep', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: RangeQuery });
    const userId = authOf(req).userId;
    const r = await range(userId, query);
    res.json(await deps.logs.listSleep(userId, r.from, r.to));
  });
  router.delete('/progress/sleep/:id', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    await deps.logs.removeSleep(authOf(req).userId, params.id);
    res.status(204).end();
  });
  router.get('/progress/steps', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: RangeQuery });
    const userId = authOf(req).userId;
    const r = await range(userId, query);
    res.json(await deps.logs.listSteps(userId, r.from, r.to));
  });

  // ----- Analytics -----
  router.get('/progress/streaks', ...auth, async (req, res) => {
    res.json(await deps.progress.streaks(authOf(req).userId));
  });
  router.get('/progress/badges', ...auth, async (req, res) => {
    res.json(await deps.progress.badges(authOf(req).userId, resolveLocale(req)));
  });
  router.get('/progress/summary', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: SummaryQuery });
    const data = await deps.progress.summary(authOf(req).userId, query.range, query.date);
    res.json(await deps.progress.view(data, resolveLocale(req)));
  });
  router.get('/progress/export.csv', ...auth, exportLimit, async (req, res) => {
    const { query } = validateRequest(req, { query: ExportQuery });
    const csv = await deps.progress.exportCsv(authOf(req).userId, query.from, query.to);
    res
      .type('text/csv; charset=utf-8')
      .attachment(`nutrix-progress-${query.from}-to-${query.to}.csv`)
      .send(csv);
  });
  router.get('/progress/report.pdf', ...auth, exportLimit, async (req, res) => {
    const { query } = validateRequest(req, { query: ReportPdfQuery });
    const locale = resolveLocale(req);
    const data = await deps.progress.summary(authOf(req).userId, query.range, query.date);
    const pdf = await renderReportPdf(await deps.progress.view(data, locale), locale, new Date());
    res.type('application/pdf').attachment(`nutrix-${query.range}-${data.from}.pdf`).send(pdf);
  });
  router.get('/progress/weekly-reports', ...auth, async (req, res) => {
    res.json(await deps.weeklyReports.list(authOf(req).userId, resolveLocale(req)));
  });
  router.get('/progress/weekly-reports/:weekStart', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: WeeklyReportParams });
    res.json(
      await deps.weeklyReports.get(authOf(req).userId, params.weekStart, resolveLocale(req)),
    );
  });

  // ----- Notifications -----
  router.post('/notifications/push-tokens', ...auth, tokenLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: PushTokenRequest });
    res
      .status(201)
      .json(await deps.notifications.registerToken(authOf(req).userId, body.token, body.platform));
  });
  router.delete('/notifications/push-tokens', ...auth, async (req, res) => {
    const { body } = validateRequest(req, { body: PushTokenDeleteRequest });
    await deps.notifications.unregisterToken(authOf(req).userId, body.token);
    res.status(204).end();
  });
  router.get('/notifications/preferences', ...auth, async (req, res) => {
    res.json(await deps.notifications.preferences(authOf(req).userId));
  });
  router.patch('/notifications/preferences', ...auth, async (req, res) => {
    const { body } = validateRequest(req, { body: PreferencesPatch });
    res.json(await deps.notifications.updatePreferences(authOf(req).userId, body));
  });
  router.get('/notifications', ...auth, async (req, res) => {
    const { query } = validateRequest(req, { query: InboxQuery });
    res.json(await deps.notifications.list(authOf(req).userId, resolveLocale(req), query));
  });
  router.get('/notifications/unread-count', ...auth, async (req, res) => {
    res.json({ unreadCount: await deps.notifications.unreadCount(authOf(req).userId) });
  });
  router.post('/notifications/read-all', ...auth, async (req, res) => {
    res.json(await deps.notifications.markAllRead(authOf(req).userId));
  });
  router.post('/notifications/:id/read', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: IdParams });
    res.json(await deps.notifications.markRead(authOf(req).userId, params.id));
  });

  // ----- Home screen -----
  router.get('/dashboard/today', ...auth, async (req, res) => {
    res.json(await deps.dashboard.today(authOf(req).userId, resolveLocale(req)));
  });

  return router;
}

export function registerProgressOpenApi(registry: ApiRegistry): void {
  const unauthorized = problemResponse('Not signed in');
  const notFound = problemResponse('NOT_FOUND');
  const invalid = problemResponse('VALIDATION_FAILED');
  const limited = problemResponse('RATE_LIMITED');
  const ok = (description: string, schema: Parameters<typeof jsonContent>[0]) => ({
    description,
    ...jsonContent(schema),
  });
  const get = (
    path: string,
    tags: string[],
    summary: string,
    response: Parameters<typeof ok>[1],
    query?: z.ZodObject,
  ) => {
    registry.registerPath({
      method: 'get',
      path,
      tags,
      security: secured,
      summary,
      ...(query ? { request: { query } } : {}),
      responses: { 200: ok(summary, response), 400: invalid, 401: unauthorized },
    });
  };

  const progress = ['Progress'];
  registry.registerPath({
    method: 'post',
    path: '/v1/progress/sync',
    tags: progress,
    security: secured,
    summary: 'Offline upload of body metrics, sleep and steps (Idempotency-Key required)',
    description:
      'Body metrics and sleep upsert by clientId (ULID), steps by (localDate, source); the later clientUpdatedAt wins; `deleted: true` is a tombstone. A new latest weigh-in updates the profile weight, which recomputes targets. Badges are evaluated after the sync.',
    request: {
      headers: z.object({
        'Idempotency-Key': z.string().describe('8–100 chars [A-Za-z0-9_-], one per upload attempt'),
      }),
      body: { required: true, ...jsonContent(ProgressSyncRequest) },
    },
    responses: {
      200: ok('Per-entry results', ProgressSyncResponse),
      400: problemResponse('VALIDATION_FAILED or IDEMPOTENCY_KEY_REQUIRED'),
      401: unauthorized,
      409: problemResponse('IDEMPOTENCY_IN_PROGRESS'),
      422: problemResponse('IDEMPOTENCY_KEY_REUSED'),
      429: limited,
    },
  });
  get(
    '/v1/progress/body-metrics',
    progress,
    'Body measurements in a date range (default: last 90 days)',
    BodyMetricListResponse,
    RangeQuery,
  );
  get(
    '/v1/progress/sleep',
    progress,
    'Sleep logs in a date range (default: last 90 days)',
    SleepListResponse,
    RangeQuery,
  );
  get(
    '/v1/progress/steps',
    progress,
    'Steps per day (Health Connect wins over manual)',
    StepListResponse,
    RangeQuery,
  );
  for (const [path, what] of [
    ['/v1/progress/body-metrics/{id}', 'measurement'],
    ['/v1/progress/sleep/{id}', 'sleep log'],
  ] as const) {
    registry.registerPath({
      method: 'delete',
      path,
      tags: progress,
      security: secured,
      summary: `Delete a ${what} (kept as a tombstone for offline devices)`,
      request: { params: IdParams },
      responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
    });
  }
  get(
    '/v1/progress/streaks',
    progress,
    'Workout, logging and water streaks (your time zone)',
    StreaksSchema,
  );
  get(
    '/v1/progress/badges',
    progress,
    'All badges with progress; earned ones have earnedAt',
    BadgesResponse,
  );
  get(
    '/v1/progress/summary',
    progress,
    'Week (Mon–Sun) or month summary: weight trend, intake vs targets, adherence, volume, PRs, streaks, badges, insights',
    SummarySchema,
    SummaryQuery,
  );
  registry.registerPath({
    method: 'get',
    path: '/v1/progress/export.csv',
    tags: progress,
    security: secured,
    summary: 'Daily CSV export (at most 400 days; 10 exports an hour)',
    request: { query: ExportQuery },
    responses: {
      200: { description: 'CSV, one row per day', content: { 'text/csv': { schema: z.string() } } },
      400: invalid,
      401: unauthorized,
      429: limited,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/progress/report.pdf',
    tags: progress,
    security: secured,
    summary: 'Printable week or month report in your language (en/hi)',
    request: { query: ReportPdfQuery },
    responses: {
      200: { description: 'PDF', content: { 'application/pdf': { schema: z.string() } } },
      400: invalid,
      401: unauthorized,
      429: limited,
    },
  });
  get(
    '/v1/progress/weekly-reports',
    progress,
    'Weekly reports, newest first (made every Monday 06:00 local)',
    WeeklyReportListResponse,
  );
  registry.registerPath({
    method: 'get',
    path: '/v1/progress/weekly-reports/{weekStart}',
    tags: progress,
    security: secured,
    summary: 'One weekly report (stored numbers, text in your language)',
    request: { params: WeeklyReportParams },
    responses: { 200: ok('Weekly report', WeeklyReportSchema), 401: unauthorized, 404: notFound },
  });

  const notifications = ['Notifications'];
  registry.registerPath({
    method: 'post',
    path: '/v1/notifications/push-tokens',
    tags: notifications,
    security: secured,
    summary: 'Register this device for push (Expo push token)',
    request: { body: { required: true, ...jsonContent(PushTokenRequest) } },
    responses: {
      201: ok(
        'Registered',
        z.object({ token: z.string(), platform: z.string(), registeredAt: z.date() }),
      ),
      400: invalid,
      401: unauthorized,
      429: limited,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/v1/notifications/push-tokens',
    tags: notifications,
    security: secured,
    summary: 'Unregister a device (on sign-out)',
    request: { body: { required: true, ...jsonContent(PushTokenDeleteRequest) } },
    responses: { 204: { description: 'Unregistered' }, 400: invalid, 401: unauthorized },
  });
  get(
    '/v1/notifications/preferences',
    notifications,
    'Per-category opt-in, push, reminder times and quiet hours',
    PreferencesSchema,
  );
  registry.registerPath({
    method: 'patch',
    path: '/v1/notifications/preferences',
    tags: notifications,
    security: secured,
    summary: 'Change notification preferences (partial)',
    request: { body: { required: true, ...jsonContent(PreferencesPatch) } },
    responses: { 200: ok('Preferences', PreferencesSchema), 400: invalid, 401: unauthorized },
  });
  get(
    '/v1/notifications',
    notifications,
    'Inbox, newest first (cursor pagination)',
    InboxResponse,
    InboxQuery,
  );
  get('/v1/notifications/unread-count', notifications, 'Unread notifications', UnreadResponse);
  registry.registerPath({
    method: 'post',
    path: '/v1/notifications/read-all',
    tags: notifications,
    security: secured,
    summary: 'Mark every notification read',
    responses: {
      200: ok('Marked', z.object({ marked: z.number(), unreadCount: z.number() })),
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/notifications/{id}/read',
    tags: notifications,
    security: secured,
    summary: 'Mark one notification read',
    request: { params: IdParams },
    responses: { 200: ok('Unread count after', UnreadResponse), 401: unauthorized, 404: notFound },
  });

  get(
    '/v1/dashboard/today',
    ['Dashboard'],
    "Home screen: today's workout, nutrition, water, steps, sleep, streaks, unread count, coach proposals, latest weekly report",
    DashboardSchema,
  );
}
