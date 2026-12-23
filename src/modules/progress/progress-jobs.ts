import { Types, type Model } from 'mongoose';
import type { Logger } from 'pino';
import { errors } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import { mondayOf } from '../../engine/progress/streaks.js';
import { dueWithin, inQuietHours, localTimeIn, minutesOf } from '../../engine/progress/time.js';
import { addDays, localDateIn, weekdayOf } from '../../engine/workout/session.js';
import type { FoodLogEntryDoc, WaterEntryDoc } from '../nutrition/food-log.model.js';
import type { DietContextService } from '../nutrition/diet-context.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { WorkoutPlanDoc } from '../workouts/workout-plan.model.js';
import type { WorkoutSessionDoc } from '../workouts/workout-session.model.js';
import type { NotificationPreferencesDoc } from './notification.models.js';
import {
  REMINDER_CATEGORIES,
  type NotificationService,
  type UserLite,
} from './notification.service.js';
import { PROGRESS_ENGINE_VERSION, ProgressService, type SummaryData } from './progress.service.js';
import type { WeeklyReportDoc } from './progress.models.js';

export const PROGRESS_JOBS = { reminders: 'reminders', weeklyReports: 'weekly-reports' } as const;
export const REMINDERS_SCHEDULER_ID = 'progress-reminders';
export const WEEKLY_REPORTS_SCHEDULER_ID = 'progress-weekly-reports';

/** Weekly reports are due at this local time on Monday (for the week that just ended). */
export const WEEKLY_REPORT_DUE = '06:00';
/** How often the reminder job runs; each reminder time falls in exactly one run. */
export const REMINDER_WINDOW_MINUTES = 15;
const BATCH = 200;

const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;

type UserRow = UserLite & { createdAt: Date };

/**
 * Weekly analysis. The hourly job finds users whose local time has passed Monday 06:00 and who
 * have no report for the week that ended, stores it and puts it in the inbox. Missed runs catch
 * up later in the week; the unique (userId, weekStart) index makes repeats no-ops.
 */
export class WeeklyReportService {
  constructor(
    private readonly deps: {
      reports: Model<WeeklyReportDoc>;
      users: Model<UserRow>;
      progress: ProgressService;
      profiles: ProfileService;
      notifications: NotificationService;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Monday of the most recent week whose report is due at `now` in `timezone`. */
  static dueWeekStart(timezone: string, now: Date): string {
    const local = localTimeIn(timezone, now);
    const monday = mondayOf(local.localDate);
    const pastDue = local.localDate > monday || local.minuteOfDay >= minutesOf(WEEKLY_REPORT_DUE);
    return addDays(monday, pastDue ? -7 : -14);
  }

  async run(): Promise<{ generated: number; checked: number }> {
    const now = this.now();
    let generated = 0;
    let checked = 0;
    const cursor = this.deps.users
      .find({ status: 'active' }, { timezone: 1, createdAt: 1, locale: 1 })
      .sort({ _id: 1 })
      .lean<UserRow[]>()
      .cursor({ batchSize: BATCH });
    let batch: { userId: Types.ObjectId; weekStart: string }[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const existing = await this.deps.reports
        .find(
          {
            userId: { $in: batch.map((b) => b.userId) },
            weekStart: { $in: [...new Set(batch.map((b) => b.weekStart))] },
          },
          { userId: 1, weekStart: 1 },
        )
        .lean<Pick<WeeklyReportDoc, 'userId' | 'weekStart'>[]>();
      const have = new Set(existing.map((e) => `${e.userId.toHexString()}:${e.weekStart}`));
      for (const b of batch) {
        if (have.has(`${b.userId.toHexString()}:${b.weekStart}`)) continue;
        try {
          if (await this.generate(b.userId.toHexString(), b.weekStart)) generated += 1;
        } catch (err) {
          this.deps.logger.warn({ err, userId: b.userId.toHexString() }, 'weekly report failed');
        }
      }
      batch = [];
    };
    for await (const u of cursor as AsyncIterable<UserRow>) {
      checked += 1;
      const tz = u.timezone ?? 'Asia/Kolkata';
      const weekStart = WeeklyReportService.dueWeekStart(tz, now);
      // No report for a week that ended before the account existed.
      if (localDateIn(tz, u.createdAt) > addDays(weekStart, 6)) continue;
      batch.push({ userId: u._id, weekStart });
      if (batch.length >= BATCH) await flush();
    }
    await flush();
    return { generated, checked };
  }

  /** Builds and stores one report; false if it already existed or onboarding isn't done. */
  async generate(userId: string, weekStart: string): Promise<boolean> {
    const { onboardingCompleted } = await this.deps.profiles.context(userId);
    if (!onboardingCompleted) return false;
    const summary = await this.deps.progress.summary(userId, 'week', weekStart);
    const headline = ProgressService.headline(summary.insights);
    try {
      await this.deps.reports.create({
        userId: new Types.ObjectId(userId),
        weekStart: summary.from,
        weekEnd: summary.to,
        summary: summary as unknown as Record<string, unknown>,
        headline,
        engineVersion: PROGRESS_ENGINE_VERSION,
        generatedAt: this.now(),
      });
    } catch (err) {
      if (isDuplicateKey(err)) return false;
      throw err;
    }
    await this.deps.notifications.notify(userId, {
      category: 'weekly_report',
      code: 'weekly_report_ready',
      params: { weekStart: summary.from },
      link: `nutrix://progress/weekly/${summary.from}`,
      dedupKey: `${userId}:weekly_report:${summary.from}`,
    });
    return true;
  }

  async list(userId: string, locale: Locale, limit = 12) {
    const docs = await this.deps.reports
      .find(
        { userId: new Types.ObjectId(userId) },
        { weekStart: 1, weekEnd: 1, headline: 1, generatedAt: 1 },
      )
      .sort({ weekStart: -1 })
      .limit(Math.min(52, Math.max(1, limit)))
      .lean<WeeklyReportDoc[]>();
    return {
      items: docs.map((d) => ({
        weekStart: d.weekStart,
        weekEnd: d.weekEnd,
        generatedAt: d.generatedAt,
        headline: d.headline ? this.headlineView(d.headline, locale) : null,
      })),
    };
  }

  headlineView(h: NonNullable<WeeklyReportDoc['headline']>, locale: Locale) {
    // Reuse the summary view's insight rendering for one insight.
    return this.deps.progress.insightText(h, locale);
  }

  async latest(userId: string, locale: Locale) {
    const d = await this.deps.reports
      .findOne(
        { userId: new Types.ObjectId(userId) },
        { weekStart: 1, weekEnd: 1, headline: 1, generatedAt: 1 },
      )
      .sort({ weekStart: -1 })
      .lean<WeeklyReportDoc>();
    return d
      ? {
          weekStart: d.weekStart,
          weekEnd: d.weekEnd,
          generatedAt: d.generatedAt,
          headline: d.headline ? this.headlineView(d.headline, locale) : null,
        }
      : null;
  }

  async get(userId: string, weekStart: string, locale: Locale) {
    const d = await this.deps.reports
      .findOne({ userId: new Types.ObjectId(userId), weekStart })
      .lean<WeeklyReportDoc>();
    if (!d) throw errors.notFound('Report not found.');
    return {
      weekStart: d.weekStart,
      weekEnd: d.weekEnd,
      generatedAt: d.generatedAt,
      headline: d.headline ? this.headlineView(d.headline, locale) : null,
      summary: await this.deps.progress.view(d.summary as unknown as SummaryData, locale),
    };
  }

  async deleteForUser(userId: string): Promise<void> {
    await this.deps.reports.deleteMany({ userId: new Types.ObjectId(userId) });
  }
}

/**
 * Reminders, every 15 minutes. A reminder is sent at the user's chosen local time when it is
 * still useful (workout scheduled and not done; nothing logged yet; water below target), never
 * in quiet hours, and at most once per user, category and day (de-dup key).
 */
export class ReminderService {
  constructor(
    private readonly deps: {
      preferences: Model<NotificationPreferencesDoc>;
      users: Model<UserLite>;
      plans: Model<WorkoutPlanDoc>;
      sessions: Model<WorkoutSessionDoc>;
      foodEntries: Model<FoodLogEntryDoc>;
      water: Model<WaterEntryDoc>;
      diet: DietContextService;
      notifications: NotificationService;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  async run(windowMinutes = REMINDER_WINDOW_MINUTES): Promise<{ sent: number; checked: number }> {
    // Floor to the run's slot (every UTC offset is a multiple of 15 minutes), so a run that
    // starts a little late still covers exactly its own window.
    const step = windowMinutes * 60_000;
    const now = new Date(Math.floor(this.now().getTime() / step) * step);
    let sent = 0;
    let checked = 0;
    const cursor = this.deps.preferences
      .find({ $or: REMINDER_CATEGORIES.map((c) => ({ [`categories.${c}.enabled`]: true })) })
      .lean<NotificationPreferencesDoc[]>()
      .cursor({ batchSize: BATCH });
    for await (const prefs of cursor as AsyncIterable<NotificationPreferencesDoc>) {
      checked += 1;
      try {
        sent += await this.forUser(prefs, now, windowMinutes);
      } catch (err) {
        this.deps.logger.warn({ err, userId: prefs.userId.toHexString() }, 'reminders failed');
      }
    }
    return { sent, checked };
  }

  private async forUser(prefs: NotificationPreferencesDoc, now: Date, windowMinutes: number) {
    const user = await this.deps.users
      .findById(prefs.userId, { timezone: 1, status: 1 })
      .lean<UserLite>();
    if (!user || (user.status && user.status !== 'active')) return 0;
    const local = localTimeIn(user.timezone ?? 'Asia/Kolkata', now);
    if (inQuietHours(local.minuteOfDay, prefs.quietHours)) return 0;
    const userId = prefs.userId.toHexString();
    const today = local.localDate;
    let sent = 0;
    for (const category of REMINDER_CATEGORIES) {
      const pref = prefs.categories[category];
      if (!pref.enabled || !pref.time || !dueWithin(pref.time, local, windowMinutes)) continue;
      const params = await this.check(category, prefs.userId, userId, today);
      if (!params) continue;
      const n = await this.deps.notifications.notify(userId, {
        category,
        code: category,
        params,
        link: category === 'workout_reminder' ? 'nutrix://workouts/today' : 'nutrix://diet/today',
        dedupKey: `${userId}:${category}:${today}`,
        deferPush: false,
      });
      if (n) sent += 1;
    }
    return sent;
  }

  /** Message params when the reminder is still useful today, else null. */
  private async check(
    category: (typeof REMINDER_CATEGORIES)[number],
    uid: Types.ObjectId,
    userId: string,
    today: string,
  ): Promise<Record<string, string | number> | null> {
    if (category === 'workout_reminder') {
      const plan = await this.deps.plans
        .findOne({ userId: uid, status: 'active' }, { startLocalDate: 1, schedule: 1, days: 1 })
        .lean<WorkoutPlanDoc>();
      if (!plan || today < plan.startLocalDate) return null;
      const entry = plan.schedule.find((s) => s.weekday === weekdayOf(today));
      const day = entry ? plan.days.find((d) => d.dayIndex === entry.dayIndex) : undefined;
      if (!day) return null;
      const done = await this.deps.sessions.exists({
        userId: uid,
        localDate: today,
        status: 'completed',
      });
      if (done) return null;
      return { title__en: day.title.en, title__hi: day.title.hi ?? day.title.en };
    }
    if (category === 'meal_logging_reminder') {
      const logged = await this.deps.foodEntries.exists({
        userId: uid,
        localDate: today,
        deleted: false,
      });
      return logged ? null : {};
    }
    const ctx = await this.deps.diet.maybeForUser(userId);
    if (!ctx?.display.showWaterTarget) return null;
    const [agg] = await this.deps.water.aggregate<{ ml: number }>([
      { $match: { userId: uid, localDate: today, deleted: false } },
      { $group: { _id: null, ml: { $sum: '$ml' } } },
    ]);
    const ml = agg?.ml ?? 0;
    return ml >= ctx.targets.waterMl ? null : { ml, targetMl: ctx.targets.waterMl };
  }
}
