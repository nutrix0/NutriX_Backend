import { Types, type Model } from 'mongoose';
import type { Logger } from 'pino';
import { errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import {
  consistencyHeatmap,
  dailyStreak,
  intakeVsTarget,
  mean,
  newlyEarned,
  progressTowards,
  scheduledDates,
  workoutAdherence,
  workoutStreak,
  type AchievementRule,
  type AchievementStats,
  type Streak,
  type WorkoutStreak,
} from '../../engine/progress/index.js';
import { goalPace, weightTrend, type GoalPace } from '../../engine/progress/weight.js';
import { e1rmProgression, setsPerMuscle } from '../../engine/progress/strength.js';
import { insights as computeInsights, type Insight } from '../../engine/progress/insights.js';
import { mondayOf } from '../../engine/progress/streaks.js';
import type { Goal } from '../../engine/vocab.js';
import { addDays, dayNumber, localDateIn } from '../../engine/workout/session.js';
import type { FoodLogEntryDoc, WaterEntryDoc } from '../nutrition/food-log.model.js';
import type { DietContextService } from '../nutrition/diet-context.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { TargetsService } from '../targets/targets.service.js';
import type { ExerciseLibrary } from '../workouts/exercise-library.js';
import type { PersonalRecordDoc } from '../workouts/personal-record.model.js';
import type { WorkoutPlanDoc } from '../workouts/workout-plan.model.js';
import type { WorkoutSessionDoc } from '../workouts/workout-session.model.js';
import type { TrainingContextService } from '../workouts/training-context.js';
import type { NotificationService } from './notification.service.js';
import { insightView, WEIGHT_STATEMENT_MESSAGES, fill } from './progress.messages.js';
import { stepsPerDay } from './progress-log.service.js';
import type {
  AchievementDoc,
  BodyMetricDoc,
  SleepLogDoc,
  StepLogDoc,
  UserAchievementDoc,
} from './progress.models.js';
import { withRequestCache } from '../../core/http/request-cache.js';

/**
 * Progress analytics: streaks, badges, weekly/monthly summaries and CSV export. Numbers come
 * from the pure engine (src/engine/progress); this service only gathers the data.
 */

export const PROGRESS_ENGINE_VERSION = 'progress-1';
export const SUMMARY_RANGES = ['week', 'month'] as const;
export type SummaryRange = (typeof SUMMARY_RANGES)[number];
/** The week view looks back this many extra days so the weight trend has enough weigh-ins. */
const WEEK_TREND_LOOKBACK_DAYS = 21;
export const EXPORT_MAX_DAYS = 400;
const WEIGHT_GOALS: readonly Goal[] = ['weight_loss', 'fat_loss', 'muscle_gain', 'weight_gain'];

export interface Streaks {
  workout: WorkoutStreak;
  logging: Streak;
  /** Null when the water target is hidden (fluid guidance from a doctor). */
  water: Streak | null;
}

interface DayAgg {
  _id: string;
  entries: number;
  kcal: number;
  proteinG: number;
}

export interface SummaryData {
  range: SummaryRange;
  from: string;
  to: string;
  /** Last day with data so far (≤ today). */
  elapsedTo: string;
  elapsedDays: number;
  timezone: string;
  engineVersion: string;
  display: { showCalorieNumbers: boolean; showWaterTarget: boolean };
  weight: ReturnType<typeof weightTrend> & {
    windowFrom: string;
    pace: GoalPace;
    plannedKgPerWeek: number | null;
    goal: Goal | null;
  };
  intake: {
    targets: {
      kcal: number | null;
      kcalRange: { min: number; max: number } | null;
      proteinG: number;
    };
    days: {
      localDate: string;
      logged: boolean;
      kcal: number | null;
      kcalPct: number | null;
      inRange: boolean | null;
      proteinG: number | null;
      proteinPct: number | null;
      proteinMet: boolean | null;
    }[];
    loggedDays: number;
    avgKcal: number | null;
    avgProteinG: number | null;
    daysInRange: number | null;
    daysAboveRange: number | null;
    daysBelowRange: number | null;
    daysProteinMet: number;
  } | null;
  water: {
    targetMl: number | null;
    days: { localDate: string; ml: number; met: boolean | null }[];
    daysLogged: number;
    daysMet: number | null;
    avgMl: number | null;
  };
  workouts: {
    adherence: { scheduled: number; done: number; extra: number; pct: number | null };
    sessions: number;
    setCount: number;
    volumeKg: number;
    durationMin: number;
    setsPerMuscle: Record<string, number>;
    hardSetsPerMuscleTarget: { min: number; max: number } | null;
    e1rm: {
      exerciseId: string;
      name: { en: string; hi: string } | null;
      points: { localDate: string; e1rmKg: number }[];
      firstKg: number;
      bestKg: number;
      lastKg: number;
      changeKg: number | null;
      changePct: number | null;
    }[];
  };
  personalRecords: {
    exerciseId: string;
    name: { en: string; hi: string } | null;
    type: string;
    value: number;
    unit: string;
    localDate: string;
  }[];
  sleep: { nights: number; avgHours: number | null; avgQuality: number | null };
  steps: {
    days: { localDate: string; count: number; source: string }[];
    daysLogged: number;
    avgSteps: number | null;
    totalSteps: number;
  };
  streaks: Streaks;
  badges: { code: string; earnedAt: Date }[];
  heatmap: ReturnType<typeof consistencyHeatmap>;
  insights: Insight[];
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;

export class ProgressService {
  constructor(
    private readonly deps: {
      sessions: Model<WorkoutSessionDoc>;
      plans: Model<WorkoutPlanDoc>;
      records: Model<PersonalRecordDoc>;
      foodEntries: Model<FoodLogEntryDoc>;
      water: Model<WaterEntryDoc>;
      bodyMetrics: Model<BodyMetricDoc>;
      sleep: Model<SleepLogDoc>;
      steps: Model<StepLogDoc>;
      achievements: Model<AchievementDoc>;
      userAchievements: Model<UserAchievementDoc>;
      diet: DietContextService;
      targets: TargetsService;
      profiles: ProfileService;
      training: TrainingContextService;
      exercises: ExerciseLibrary;
      notifications: NotificationService;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  async today(userId: string) {
    const timezone = await this.deps.training.timezoneOf(userId);
    return { timezone, today: localDateIn(timezone, this.now()) };
  }

  // ----- raw series --------------------------------------------------------------------------
  private async planHistory(uid: Types.ObjectId, timezone: string) {
    const plans = await this.deps.plans
      .find(
        { userId: uid, status: { $in: ['active', 'archived'] }, activatedAt: { $exists: true } },
        { startLocalDate: 1, schedule: 1, status: 1, archivedAt: 1 },
      )
      .lean<Pick<WorkoutPlanDoc, 'startLocalDate' | 'schedule' | 'status' | 'archivedAt'>[]>();
    return plans.map((p) => ({
      startLocalDate: p.startLocalDate,
      weekdays: p.schedule.map((s) => s.weekday),
      endLocalDate:
        p.status === 'archived' && p.archivedAt ? localDateIn(timezone, p.archivedAt) : undefined,
    }));
  }

  private completedDates(uid: Types.ObjectId, from?: string, to?: string) {
    return this.deps.sessions.distinct('localDate', {
      userId: uid,
      status: 'completed',
      ...(from && to ? { localDate: { $gte: from, $lte: to } } : {}),
    }) as Promise<string[]>;
  }

  private waterByDay(uid: Types.ObjectId, from?: string, to?: string) {
    return this.deps.water.aggregate<{ _id: string; ml: number }>([
      {
        $match: {
          userId: uid,
          deleted: false,
          ...(from && to ? { localDate: { $gte: from, $lte: to } } : {}),
        },
      },
      { $group: { _id: '$localDate', ml: { $sum: '$ml' } } },
    ]);
  }

  private intakeByDay(uid: Types.ObjectId, from: string, to: string) {
    return this.deps.foodEntries.aggregate<DayAgg>([
      { $match: { userId: uid, deleted: false, localDate: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: '$localDate',
          entries: { $sum: 1 },
          kcal: { $sum: '$nutrients.kcal' },
          proteinG: { $sum: '$nutrients.proteinG' },
        },
      },
    ]);
  }

  // ----- streaks -----------------------------------------------------------------------------
  /** All three streaks from the full history, in the user's time zone. */
  async streaks(userId: string): Promise<Streaks> {
    const uid = new Types.ObjectId(userId);
    const { timezone, today } = await this.today(userId);
    const [plans, completed, logged, water, ctx] = await Promise.all([
      this.planHistory(uid, timezone),
      this.completedDates(uid),
      this.deps.foodEntries.distinct('localDate', { userId: uid, deleted: false }) as Promise<
        string[]
      >,
      this.waterByDay(uid),
      this.deps.diet.maybeForUser(userId),
    ]);
    const first = plans.map((p) => p.startLocalDate).sort()[0];
    const scheduled = first ? scheduledDates(plans, first, today) : [];
    const waterTarget = ctx?.display.showWaterTarget ? ctx.targets.waterMl : null;
    return {
      workout: workoutStreak({ scheduled, completed, today }),
      logging: dailyStreak(logged, today),
      water: waterTarget
        ? dailyStreak(
            water.filter((w) => w.ml >= waterTarget).map((w) => w._id),
            today,
          )
        : null,
    };
  }

  // ----- achievements ------------------------------------------------------------------------
  async stats(userId: string, streaks?: Streaks): Promise<AchievementStats> {
    const uid = new Types.ObjectId(userId);
    const [s, workouts, records, volume, logDays, weighIns, sleepLogs, maxSteps] =
      await Promise.all([
        streaks ?? this.streaks(userId),
        this.deps.sessions.countDocuments({ userId: uid, status: 'completed' }),
        this.deps.records.countDocuments({ userId: uid, baseline: false }),
        this.deps.sessions.aggregate<{ kg: number }>([
          { $match: { userId: uid, status: 'completed' } },
          { $group: { _id: null, kg: { $sum: '$totals.volumeKg' } } },
        ]),
        this.deps.foodEntries.distinct('localDate', { userId: uid, deleted: false }),
        this.deps.bodyMetrics.countDocuments({
          userId: uid,
          deleted: false,
          weightKg: { $exists: true },
        }),
        this.deps.sleep.countDocuments({ userId: uid, deleted: false }),
        this.deps.steps
          .findOne({ userId: uid, deleted: false }, { count: 1 })
          .sort({ count: -1 })
          .lean<{ count: number }>(),
      ]);
    return {
      workouts_completed: workouts,
      personal_records: records,
      workout_streak_longest: s.workout.longest,
      logging_streak_longest: s.logging.longest,
      water_streak_longest: s.water?.longest ?? 0,
      food_log_days: logDays.length,
      weigh_ins: weighIns,
      sleep_logs: sleepLogs,
      max_daily_steps: maxSteps?.count ?? 0,
      total_volume_kg: Math.round(volume[0]?.kg ?? 0),
    };
  }

  private async rules() {
    const docs = await this.deps.achievements
      .find({ active: true })
      .sort({ order: 1 })
      .lean<AchievementDoc[]>();
    return {
      docs,
      rules: docs.map(
        (d) => ({ code: d.code, metric: d.metric, threshold: d.threshold }) as AchievementRule,
      ),
    };
  }

  /**
   * Awards badges whose rule is now met. Idempotent: the unique (userId, code) index makes a
   * concurrent second run a no-op. Each new badge also goes to the inbox (and push if opted in).
   */
  async evaluateAchievements(userId: string): Promise<string[]> {
    const uid = new Types.ObjectId(userId);
    const [{ docs, rules }, stats, earned] = await Promise.all([
      this.rules(),
      this.stats(userId),
      this.deps.userAchievements.distinct('code', { userId: uid }) as Promise<string[]>,
    ]);
    const codes = newlyEarned(rules, stats, new Set(earned));
    const awarded: string[] = [];
    const now = this.now();
    for (const code of codes) {
      const def = docs.find((d) => d.code === code);
      if (!def) continue;
      try {
        await this.deps.userAchievements.create({
          userId: uid,
          code,
          earnedAt: now,
          value: stats[def.metric as keyof AchievementStats],
        });
      } catch (err) {
        if (isDuplicateKey(err)) continue;
        throw err;
      }
      awarded.push(code);
      await this.deps.notifications.notify(userId, {
        category: 'achievements',
        code: 'achievement_earned',
        params: {
          code,
          badge__en: def.title.en,
          badge__hi: def.title.hi,
          description__en: def.description.en,
          description__hi: def.description.hi,
        },
        link: `nutrix://progress/badges/${code}`,
        dedupKey: `${userId}:achievement:${code}`,
      });
    }
    return awarded;
  }

  /** Never fails the caller (used right after syncs). */
  async evaluateQuietly(userId: string): Promise<string[]> {
    try {
      // Read-only after the sync's writes: share profile/targets reads across the stats queries.
      return await withRequestCache(() => this.evaluateAchievements(userId));
    } catch (err) {
      this.deps.logger.warn({ err, userId }, 'achievement evaluation failed');
      return [];
    }
  }

  async badges(userId: string, locale: Locale) {
    const uid = new Types.ObjectId(userId);
    const [{ docs, rules }, stats, earned] = await Promise.all([
      this.rules(),
      this.stats(userId),
      this.deps.userAchievements.find({ userId: uid }).lean<UserAchievementDoc[]>(),
    ]);
    const byCode = new Map(earned.map((e) => [e.code, e]));
    const items = docs.map((d, i) => {
      const e = byCode.get(d.code);
      const rule = rules[i] as AchievementRule;
      return {
        code: d.code,
        category: d.category,
        icon: d.icon,
        title: localize(d.title, locale),
        description: localize(d.description, locale),
        metric: d.metric,
        threshold: d.threshold,
        current: stats[rule.metric],
        progress: e ? 1 : Math.round(progressTowards(rule, stats) * 100) / 100,
        earned: !!e,
        earnedAt: e?.earnedAt ?? null,
      };
    });
    return { earnedCount: items.filter((i) => i.earned).length, total: items.length, items };
  }

  // ----- summary -----------------------------------------------------------------------------
  /** [from, to] of the week (Monday–Sunday) or calendar month containing `date`. */
  static rangeOf(range: SummaryRange, date: string) {
    if (range === 'week') {
      const from = mondayOf(date);
      return { from, to: addDays(from, 6) };
    }
    const from = `${date.slice(0, 7)}-01`;
    const nextMonth = addDays(from, 32).slice(0, 7);
    return { from, to: addDays(`${nextMonth}-01`, -1) };
  }

  async summary(userId: string, range: SummaryRange, date?: string): Promise<SummaryData> {
    const uid = new Types.ObjectId(userId);
    const { timezone, today } = await this.today(userId);
    const { from, to } = ProgressService.rangeOf(range, date ?? today);
    if (dayNumber(from) > dayNumber(today))
      throw errors.validation([{ path: 'query.date', message: 'must not be in the future' }]);
    const elapsedTo = to < today ? to : today;
    const elapsedDays = dayNumber(elapsedTo) - dayNumber(from) + 1;
    const windowFrom = range === 'week' ? addDays(from, -WEEK_TREND_LOOKBACK_DAYS) : from;
    const fromDate = new Date((dayNumber(from) - 1) * 86_400_000);
    const toDate = new Date((dayNumber(to) + 2) * 86_400_000);

    const [
      ctx,
      targetsDoc,
      profile,
      weighIns,
      intakeAgg,
      waterAgg,
      sessions,
      plans,
      records,
      sleepDocs,
      stepDocs,
      streaks,
      badges,
    ] = await Promise.all([
      this.deps.diet.maybeForUser(userId),
      this.deps.targets.refresh(userId, 'recalculation').catch(() => null),
      this.deps.profiles.context(userId),
      this.deps.bodyMetrics
        .find(
          {
            userId: uid,
            deleted: false,
            weightKg: { $exists: true },
            localDate: { $gte: windowFrom, $lte: to },
          },
          { localDate: 1, weightKg: 1, measuredAt: 1 },
        )
        .sort({ measuredAt: 1, _id: 1 })
        .lean<Pick<BodyMetricDoc, 'localDate' | 'weightKg' | 'measuredAt'>[]>(),
      this.intakeByDay(uid, from, elapsedTo),
      this.waterByDay(uid, from, elapsedTo),
      this.deps.sessions
        .find(
          { userId: uid, status: 'completed', localDate: { $gte: from, $lte: elapsedTo } },
          { localDate: 1, totals: 1, exercises: 1 },
        )
        .lean<Pick<WorkoutSessionDoc, 'localDate' | 'totals' | 'exercises'>[]>(),
      this.planHistory(uid, timezone),
      this.deps.records
        .find({ userId: uid, baseline: false, achievedAt: { $gte: fromDate, $lt: toDate } })
        .sort({ achievedAt: 1 })
        .lean<PersonalRecordDoc[]>(),
      this.deps.sleep
        .find(
          { userId: uid, deleted: false, localDate: { $gte: from, $lte: elapsedTo } },
          { hours: 1, quality: 1 },
        )
        .lean<Pick<SleepLogDoc, 'hours' | 'quality'>[]>(),
      this.deps.steps
        .find(
          { userId: uid, deleted: false, localDate: { $gte: from, $lte: elapsedTo } },
          { localDate: 1, source: 1, count: 1 },
        )
        .lean<Pick<StepLogDoc, 'localDate' | 'source' | 'count'>[]>(),
      this.streaks(userId),
      this.deps.userAchievements
        .find({ userId: uid, earnedAt: { $gte: fromDate, $lt: toDate } }, { code: 1, earnedAt: 1 })
        .sort({ earnedAt: 1 })
        .lean<UserAchievementDoc[]>(),
    ]);
    const display = ctx?.display ?? { showCalorieNumbers: true, showWaterTarget: true };

    // Weight: the last weigh-in of each local day.
    const lastPerDay = new Map<string, number>();
    for (const w of weighIns) if (w.weightKg !== undefined) lastPerDay.set(w.localDate, w.weightKg);
    const trend = weightTrend(
      [...lastPerDay.entries()].map(([localDate, weightKg]) => ({ localDate, weightKg })),
    );
    const goal = (profile.sections.goal as { goal?: Goal } | undefined)?.goal ?? null;
    const planned = targetsDoc ? targetsDoc.result.energy.weeklyWeightChangeKg : null;
    const pace = planned === null ? 'unknown' : goalPace(trend, planned);

    // Intake.
    const dayList: string[] = [];
    for (let d = from; d <= elapsedTo; d = addDays(d, 1)) dayList.push(d);
    const aggByDay = new Map(intakeAgg.map((a) => [a._id, a]));
    let intake: SummaryData['intake'] = null;
    if (ctx) {
      const s = intakeVsTarget(
        dayList.map((d) => {
          const a = aggByDay.get(d);
          return {
            localDate: d,
            entries: a?.entries ?? 0,
            kcal: a?.kcal ?? 0,
            proteinG: a?.proteinG ?? 0,
          };
        }),
        ctx.targets,
      );
      const show = display.showCalorieNumbers;
      intake = {
        targets: {
          kcal: show ? ctx.targets.kcal : null,
          kcalRange: show ? ctx.targets.kcalRange : null,
          proteinG: ctx.targets.proteinG,
        },
        days: s.days.map((d) => (show ? d : { ...d, kcal: null, kcalPct: null, inRange: null })),
        loggedDays: s.loggedDays,
        avgKcal: show ? s.avgKcal : null,
        avgProteinG: s.avgProteinG,
        daysInRange: show ? s.daysInRange : null,
        daysAboveRange: show ? s.daysAboveRange : null,
        daysBelowRange: show ? s.daysBelowRange : null,
        daysProteinMet: s.daysProteinMet,
      };
    }

    // Water.
    const waterTarget = ctx && display.showWaterTarget ? ctx.targets.waterMl : null;
    const waterMap = new Map(waterAgg.map((w) => [w._id, w.ml]));
    const waterDays = dayList.map((d) => {
      const ml = waterMap.get(d) ?? 0;
      return { localDate: d, ml, met: waterTarget ? ml >= waterTarget : null };
    });
    const waterLogged = waterDays.filter((d) => d.ml > 0);
    const waterMet = waterTarget ? waterDays.filter((d) => d.met).length : null;

    // Workouts.
    const completed = sessions.map((s) => s.localDate);
    const scheduled = scheduledDates(plans, from, elapsedTo);
    const adherence = workoutAdherence(scheduled, completed, from, elapsedTo);
    const progression = e1rmProgression(
      sessions.map((s) => ({
        localDate: s.localDate,
        exercises: s.exercises.map((e) => ({
          exerciseId: e.exerciseId.toHexString(),
          sets: e.sets,
        })),
      })),
    );
    const nameOf = async (id: string) => {
      const ex = await this.deps.exercises.byId(id);
      return ex ? { en: ex.name.en, hi: ex.name.hi ?? ex.name.en } : null;
    };
    const training = targetsDoc?.result.training ?? null;

    // Records within the local range.
    const prs = records
      .map((r) => ({ r, localDate: localDateIn(timezone, r.achievedAt) }))
      .filter(({ localDate }) => localDate >= from && localDate <= to);

    // Sleep and steps.
    const steps = stepsPerDay(stepDocs);
    const totalSteps = steps.reduce((s, d) => s + d.count, 0);

    // Heatmap.
    const heatmap = consistencyHeatmap(from, elapsedTo, {
      workout: new Set(completed),
      logged: new Set(intakeAgg.filter((a) => a.entries > 0).map((a) => a._id)),
      water: new Set(waterTarget ? waterDays.filter((d) => d.met).map((d) => d.localDate) : []),
    });

    const sleepAvg = mean(sleepDocs.map((s) => s.hours));
    const insights = computeInsights({
      elapsedDays,
      weight: trend,
      pace,
      weightGoalActive: goal !== null && WEIGHT_GOALS.includes(goal),
      intake: ctx
        ? intakeVsTarget(
            dayList.map((d) => {
              const a = aggByDay.get(d);
              return {
                localDate: d,
                entries: a?.entries ?? 0,
                kcal: a?.kcal ?? 0,
                proteinG: a?.proteinG ?? 0,
              };
            }),
            ctx.targets,
          )
        : null,
      showCalories: display.showCalorieNumbers,
      workouts: adherence,
      water: waterTarget ? { daysMet: waterMet ?? 0, daysLogged: waterLogged.length } : null,
      sleep: { avgHours: sleepAvg, nights: sleepDocs.length },
      newRecords: prs.length,
    });

    return {
      range,
      from,
      to,
      elapsedTo,
      elapsedDays,
      timezone,
      engineVersion: PROGRESS_ENGINE_VERSION,
      display,
      weight: { ...trend, windowFrom, pace, plannedKgPerWeek: planned, goal },
      intake,
      water: {
        targetMl: waterTarget,
        days: waterDays,
        daysLogged: waterLogged.length,
        daysMet: waterMet,
        avgMl: waterLogged.length
          ? Math.round(waterLogged.reduce((s, d) => s + d.ml, 0) / waterLogged.length)
          : null,
      },
      workouts: {
        adherence,
        sessions: sessions.length,
        setCount: sessions.reduce((s, x) => s + x.totals.setCount, 0),
        volumeKg: r1(sessions.reduce((s, x) => s + x.totals.volumeKg, 0)),
        durationMin: Math.round(sessions.reduce((s, x) => s + x.totals.durationMin, 0)),
        setsPerMuscle: setsPerMuscle(sessions.map((s) => ({ muscleSets: s.totals.muscleSets }))),
        hardSetsPerMuscleTarget: training ? training.hardSetsPerMuscle : null,
        e1rm: await Promise.all(
          progression.map(async (p) => ({ ...p, name: await nameOf(p.exerciseId) })),
        ),
      },
      personalRecords: await Promise.all(
        prs.map(async ({ r, localDate }) => ({
          exerciseId: r.exerciseId.toHexString(),
          name: await nameOf(r.exerciseId.toHexString()),
          type: r.type,
          value: r.value,
          unit: r.unit,
          localDate,
        })),
      ),
      sleep: {
        nights: sleepDocs.length,
        avgHours: sleepAvg,
        avgQuality: mean(sleepDocs.map((s) => s.quality ?? null)),
      },
      steps: {
        days: steps,
        daysLogged: steps.length,
        avgSteps: steps.length ? Math.round(totalSteps / steps.length) : null,
        totalSteps,
      },
      streaks,
      badges: badges.map((b) => ({ code: b.code, earnedAt: b.earnedAt })),
      heatmap,
      insights,
    };
  }

  /** Adds localized text (insight messages, weight statement, names) for one language. */
  async view(data: SummaryData, locale: Locale) {
    const defs = data.badges.length
      ? await this.deps.achievements
          .find({ code: { $in: data.badges.map((b) => b.code) } })
          .lean<AchievementDoc[]>()
      : [];
    const rate = data.weight.rateKgPerWeek;
    return {
      ...data,
      weight: {
        ...data.weight,
        message: fill(localize(WEIGHT_STATEMENT_MESSAGES[data.weight.statement], locale), {
          rate: rate === null ? 0 : Math.abs(rate),
        }),
      },
      workouts: {
        ...data.workouts,
        e1rm: data.workouts.e1rm.map(({ name, ...e }) => ({
          ...e,
          name: name ? localize(name, locale) : null,
        })),
      },
      personalRecords: data.personalRecords.map(({ name, ...p }) => ({
        ...p,
        name: name ? localize(name, locale) : null,
      })),
      badges: data.badges.map((b) => {
        const d = defs.find((x) => x.code === b.code);
        return {
          ...b,
          title: d ? localize(d.title, locale) : b.code,
          icon: d?.icon ?? 'medal',
        };
      }),
      insights: data.insights.map((i) => insightView(i, locale)),
    };
  }

  /** One insight with its message (weekly report headlines). */
  insightText(i: { code: string; tone: string; params: Record<string, number> }, locale: Locale) {
    return insightView(i as Insight, locale);
  }

  /** The first positive insight, else the first one; null without insights. */
  static headline(insights: readonly Insight[]): Insight | null {
    return insights.find((i) => i.tone === 'positive') ?? insights[0] ?? null;
  }

  // ----- export ------------------------------------------------------------------------------
  /** One row per local day: body metrics, intake, water, workouts, steps and sleep. */
  async exportCsv(userId: string, from: string, to: string): Promise<string> {
    if (dayNumber(to) < dayNumber(from))
      throw errors.validation([{ path: 'query.to', message: 'must not be before from' }]);
    if (dayNumber(to) - dayNumber(from) + 1 > EXPORT_MAX_DAYS)
      throw errors.validation([
        { path: 'query.to', message: `range is limited to ${EXPORT_MAX_DAYS} days` },
      ]);
    const uid = new Types.ObjectId(userId);
    const [ctx, metrics, intake, water, sessions, sleep, steps] = await Promise.all([
      this.deps.diet.maybeForUser(userId),
      this.deps.bodyMetrics
        .find({ userId: uid, deleted: false, localDate: { $gte: from, $lte: to } })
        .sort({ measuredAt: 1, _id: 1 })
        .lean<BodyMetricDoc[]>(),
      this.intakeByDay(uid, from, to),
      this.waterByDay(uid, from, to),
      this.deps.sessions
        .find(
          { userId: uid, status: 'completed', localDate: { $gte: from, $lte: to } },
          { localDate: 1, totals: 1 },
        )
        .lean<Pick<WorkoutSessionDoc, 'localDate' | 'totals'>[]>(),
      this.deps.sleep
        .find(
          { userId: uid, deleted: false, localDate: { $gte: from, $lte: to } },
          { localDate: 1, hours: 1, quality: 1 },
        )
        .lean<Pick<SleepLogDoc, 'localDate' | 'hours' | 'quality'>[]>(),
      this.deps.steps
        .find(
          { userId: uid, deleted: false, localDate: { $gte: from, $lte: to } },
          { localDate: 1, source: 1, count: 1 },
        )
        .lean<Pick<StepLogDoc, 'localDate' | 'source' | 'count'>[]>(),
    ]);
    const showKcal = ctx?.display.showCalorieNumbers ?? true;
    const fields = [
      'weightKg',
      'waistCm',
      'chestCm',
      'armCm',
      'hipCm',
      'thighCm',
      'neckCm',
      'bodyFatPct',
    ] as const;
    const header = [
      'date',
      'weight_kg',
      'waist_cm',
      'chest_cm',
      'arm_cm',
      'hip_cm',
      'thigh_cm',
      'neck_cm',
      'body_fat_pct',
      'food_entries',
      ...(showKcal ? ['kcal'] : []),
      'protein_g',
      'water_ml',
      'workouts',
      'sets',
      'volume_kg',
      'workout_min',
      'steps',
      'sleep_hours',
      'sleep_quality',
    ];
    const lastMetric = new Map<string, Partial<Record<(typeof fields)[number], number>>>();
    for (const m of metrics) {
      const prior = lastMetric.get(m.localDate) ?? {};
      for (const f of fields) if (m[f] !== undefined) prior[f] = m[f];
      lastMetric.set(m.localDate, prior);
    }
    const intakeMap = new Map(intake.map((a) => [a._id, a]));
    const waterMap = new Map(water.map((w) => [w._id, w.ml]));
    const stepMap = new Map(stepsPerDay(steps).map((s) => [s.localDate, s.count]));
    const rows = [header.join(',')];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const m = lastMetric.get(d) ?? {};
      const a = intakeMap.get(d);
      const daySessions = sessions.filter((s) => s.localDate === d);
      const nights = sleep.filter((s) => s.localDate === d);
      const cells: (string | number | null | undefined)[] = [
        d,
        ...fields.map((f) => m[f]),
        a?.entries ?? 0,
        ...(showKcal ? [a ? Math.round(a.kcal) : null] : []),
        a ? r1(a.proteinG) : null,
        waterMap.get(d) ?? 0,
        daySessions.length,
        daySessions.reduce((s, x) => s + x.totals.setCount, 0),
        r1(daySessions.reduce((s, x) => s + x.totals.volumeKg, 0)),
        Math.round(daySessions.reduce((s, x) => s + x.totals.durationMin, 0)),
        stepMap.get(d),
        nights.length ? r1(nights.reduce((s, x) => s + x.hours, 0)) : null,
        mean(nights.map((n) => n.quality ?? null)),
      ];
      rows.push(cells.map((c) => (c === null || c === undefined ? '' : String(c))).join(','));
    }
    return `${rows.join('\r\n')}\r\n`;
  }

  /** Account deletion (badges; the logs themselves belong to ProgressLogService). */
  async deleteForUser(userId: string): Promise<void> {
    await this.deps.userAchievements.deleteMany({ userId: new Types.ObjectId(userId) });
  }
}
