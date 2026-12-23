import { Types, type Model } from 'mongoose';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import type { AiService } from '../../ai/ai.service.js';
import type { CoachProposalService } from '../coach/coach-proposals.service.js';
import type { FoodLogService } from '../nutrition/food-log.service.js';
import type { WorkoutScheduleService } from '../workouts/workout-schedule.service.js';
import type { NotificationService } from './notification.service.js';
import type { WeeklyReportService } from './progress-jobs.js';
import { stepsPerDay } from './progress-log.service.js';
import type { ProgressService } from './progress.service.js';
import type { SleepLogDoc, StepLogDoc } from './progress.models.js';

const orNull = async <T>(p: Promise<T>, codes: string[]): Promise<T | null> => {
  try {
    return await p;
  } catch (err) {
    if (err instanceof AppError && codes.includes(err.code)) return null;
    throw err;
  }
};

/** Everything the home screen needs in one call; the parts are fetched in parallel. */
export class DashboardService {
  constructor(
    private readonly deps: {
      progress: ProgressService;
      schedule: WorkoutScheduleService;
      foodLogs: FoodLogService;
      notifications: NotificationService;
      weeklyReports: WeeklyReportService;
      coachProposals: CoachProposalService;
      ai: AiService;
      sleep: Model<SleepLogDoc>;
      steps: Model<StepLogDoc>;
    },
  ) {}

  async today(userId: string, locale: Locale) {
    const { today, timezone } = await this.deps.progress.today(userId);
    const uid = new Types.ObjectId(userId);
    const [workout, nutrition, stepDocs, sleep, streaks, unreadCount, proposals, weeklyReport] =
      await Promise.all([
        orNull(this.deps.schedule.today(userId, locale), [ErrorCode.NO_ACTIVE_PLAN]),
        orNull(this.deps.foodLogs.day(userId, today, locale), [ErrorCode.ONBOARDING_INCOMPLETE]),
        this.deps.steps
          .find(
            { userId: uid, localDate: today, deleted: false },
            { localDate: 1, source: 1, count: 1 },
          )
          .lean<Pick<StepLogDoc, 'localDate' | 'source' | 'count'>[]>(),
        this.deps.sleep
          .findOne({ userId: uid, localDate: today, deleted: false })
          .sort({ updatedAt: -1 })
          .lean<SleepLogDoc>(),
        this.deps.progress.streaks(userId),
        this.deps.notifications.unreadCount(userId),
        this.deps.ai.configured
          ? this.deps.coachProposals.list(userId, 'pending')
          : Promise.resolve(null),
        this.deps.weeklyReports.latest(userId, locale),
      ]);
    const steps = stepsPerDay(stepDocs)[0] ?? null;
    return {
      date: today,
      timezone,
      workout: workout
        ? {
            scheduled: workout.scheduled,
            title: workout.day?.title ?? null,
            estimatedMinutes: workout.day?.estimatedMinutes ?? null,
            exerciseCount: workout.day?.items.length ?? 0,
            completed: workout.sessions.some((s) => s.status === 'completed'),
            inProgress: workout.sessions.some((s) => s.status === 'in_progress'),
            planId: workout.planId,
            nextWorkout: workout.nextWorkout,
          }
        : null,
      nutrition: nutrition
        ? {
            display: nutrition.display,
            totals: nutrition.totals,
            kcalRange: nutrition.kcalRange,
            progress: nutrition.progress,
            entries: nutrition.meals.reduce((s, m) => s + m.entries.length, 0),
            plannedMeals: nutrition.planned?.meals.length ?? 0,
            plannedMealsLogged: nutrition.planned?.meals.filter((m) => m.logged).length ?? 0,
          }
        : null,
      water: nutrition ? { ml: nutrition.water.ml, targetMl: nutrition.water.targetMl } : null,
      steps: steps ? { count: steps.count, source: steps.source } : null,
      sleep: sleep ? { hours: sleep.hours, quality: sleep.quality ?? null } : null,
      streaks,
      unreadNotifications: unreadCount,
      pendingCoachProposals: proposals ? proposals.items.length : null,
      weeklyReport,
    };
  }
}
