import { Types } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import { prescribedSets, type PlanItem } from '../../engine/workout/plan.js';
import { suggestNext, type Performance } from '../../engine/workout/progression.js';
import {
  addDays,
  dayNumber,
  localDateIn,
  planWeek,
  weekdayOf,
} from '../../engine/workout/session.js';
import type { ExerciseLibrary } from './exercise-library.js';
import type { TrainingContextService } from './training-context.js';
import type { WorkoutPlanDoc } from './workout-plan.model.js';
import type { WorkoutPlanService } from './workout-plan.service.js';
import type { WorkoutSessionDoc, WorkoutSessionModel } from './workout-session.model.js';
import type { WorkoutSessionService } from './workout-session.service.js';

/** Calendar requests are limited to about a quarter. */
export const MAX_CALENDAR_DAYS = 92;

export class WorkoutScheduleService {
  constructor(
    private readonly deps: {
      plans: WorkoutPlanService;
      sessions: WorkoutSessionService;
      sessionModel: WorkoutSessionModel;
      library: ExerciseLibrary;
      context: TrainingContextService;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private async requireActive(userId: string): Promise<WorkoutPlanDoc> {
    const plan = await this.deps.plans.activePlan(userId);
    if (!plan) {
      throw new AppError(404, ErrorCode.NO_ACTIVE_PLAN, {
        detail: 'You have no active workout plan.',
      });
    }
    return plan;
  }

  private static dayFor(plan: WorkoutPlanDoc, localDate: string) {
    if (localDate < plan.startLocalDate) return undefined;
    const entry = plan.schedule.find((s) => s.weekday === weekdayOf(localDate));
    return entry ? plan.days.find((d) => d.dayIndex === entry.dayIndex) : undefined;
  }

  private async itemView(
    userId: string,
    item: WorkoutPlanDoc['days'][number]['items'][number],
    week: number,
    locale: Locale,
  ) {
    const exerciseId = item.exerciseId.toHexString();
    const ex = await this.deps.library.byId(exerciseId);
    const history = await this.deps.sessions.performances(userId, exerciseId, 2);
    const performances: Performance[] = history.map((p) => ({
      sessionId: p.sessionId,
      date: p.date,
      sets: p.sets.map((s) => ({
        setType: s.setType,
        ...(s.weightKg !== null ? { weightKg: s.weightKg } : {}),
        ...(s.reps !== null ? { reps: s.reps } : {}),
        ...(s.durationSec !== null ? { durationSec: s.durationSec } : {}),
        ...(s.distanceM !== null ? { distanceM: s.distanceM } : {}),
        ...(s.rpe !== null ? { rpe: s.rpe } : {}),
      })),
    }));
    const engineItem: Omit<PlanItem, 'itemId' | 'exerciseId' | 'order' | 'restSec'> = {
      sets: prescribedSets(item.sets, week),
      repRange: item.repRange,
      durationSecRange: item.durationSecRange,
      targetRpe: item.targetRpe,
      startingLoadKg: item.startingLoadKg,
      progression: item.progression,
    };
    const suggestion = ex
      ? suggestNext(
          engineItem,
          {
            trackingType: ex.trackingType,
            progressionIds: ex.progressionIds.map((i) => i.toHexString()),
          },
          performances,
        )
      : null;
    const progressionExercise = suggestion?.progressionExerciseId
      ? await this.deps.library.byId(suggestion.progressionExerciseId)
      : undefined;
    return {
      itemId: item.itemId,
      exerciseId,
      exercise: ex ? this.deps.library.summary(ex, locale) : null,
      order: item.order,
      plannedSets: item.sets,
      sets: prescribedSets(item.sets, week),
      repRange: item.repRange ?? null,
      durationSecRange: item.durationSecRange ?? null,
      targetRpe: item.targetRpe ?? null,
      restSec: item.restSec,
      notes: item.notes ? localize(item.notes, locale) : null,
      lastPerformance: history[0] ?? null,
      suggestion: suggestion
        ? {
            ...suggestion,
            progressionExercise: progressionExercise
              ? this.deps.library.summary(progressionExercise, locale)
              : null,
          }
        : null,
    };
  }

  /** Today's scheduled workout with last performance and next-session targets per exercise. */
  async today(userId: string, locale: Locale) {
    const plan = await this.requireActive(userId);
    const timezone = await this.deps.context.timezoneOf(userId);
    const date = localDateIn(timezone, this.now());
    const week = planWeek(plan.startLocalDate, date);
    const day = WorkoutScheduleService.dayFor(plan, date);
    const sessions = await this.deps.sessionModel
      .find(
        { userId: plan.userId, localDate: date },
        { clientId: 1, status: 1, dayIndex: 1, planId: 1 },
      )
      .lean<Pick<WorkoutSessionDoc, '_id' | 'clientId' | 'status' | 'dayIndex' | 'planId'>[]>();

    let next: { date: string; dayIndex: number; title: string } | null = null;
    for (let i = 1; i <= 7 && !next; i++) {
      const d = addDays(date, i);
      const upcoming = WorkoutScheduleService.dayFor(plan, d);
      if (upcoming)
        next = { date: d, dayIndex: upcoming.dayIndex, title: localize(upcoming.title, locale) };
    }

    return {
      date,
      weekday: weekdayOf(date),
      planId: plan._id.toHexString(),
      planWeek: week,
      rampIn: week === 1,
      scheduled: !!day,
      day: day
        ? {
            dayIndex: day.dayIndex,
            title: localize(day.title, locale),
            focus: day.focus,
            focusMuscles: day.focusMuscles,
            estimatedMinutes: day.estimatedMinutes,
            items: await Promise.all(
              day.items.map((it) => this.itemView(userId, it, week, locale)),
            ),
          }
        : null,
      sessions: sessions.map((s) => ({
        id: s._id.toHexString(),
        clientId: s.clientId,
        status: s.status,
        dayIndex: s.dayIndex ?? null,
      })),
      nextWorkout: next,
    };
  }

  /** Scheduled (active plan) and logged workouts per date. */
  async calendar(userId: string, from: string, to: string, locale: Locale) {
    const span = dayNumber(to) - dayNumber(from) + 1;
    if (span < 1 || span > MAX_CALENDAR_DAYS) {
      throw errors.validation([
        {
          path: 'query.to',
          message: `must be on or after from and at most ${MAX_CALENDAR_DAYS} days later`,
        },
      ]);
    }
    const plan = await this.deps.plans.activePlan(userId);
    const sessions = await this.deps.sessionModel
      .find(
        { userId: new Types.ObjectId(userId), localDate: { $gte: from, $lte: to } },
        { localDate: 1, status: 1, dayIndex: 1, totals: 1 },
      )
      .sort({ startedAt: 1 })
      .lean<Pick<WorkoutSessionDoc, '_id' | 'localDate' | 'status' | 'dayIndex' | 'totals'>[]>();
    const days = [];
    for (let i = 0; i < span; i++) {
      const date = addDays(from, i);
      const scheduled = plan ? WorkoutScheduleService.dayFor(plan, date) : undefined;
      days.push({
        date,
        scheduled: scheduled
          ? { dayIndex: scheduled.dayIndex, title: localize(scheduled.title, locale) }
          : null,
        sessions: sessions
          .filter((s) => s.localDate === date)
          .map((s) => ({
            id: s._id.toHexString(),
            status: s.status,
            dayIndex: s.dayIndex ?? null,
            setCount: s.totals.setCount,
            durationMin: s.totals.durationMin,
          })),
      });
    }
    return { from, to, planId: plan?._id.toHexString() ?? null, days };
  }

  /** Next-session targets for every exercise in the active plan. */
  async overloadSuggestions(userId: string, locale: Locale) {
    const plan = await this.requireActive(userId);
    const timezone = await this.deps.context.timezoneOf(userId);
    const week = planWeek(plan.startLocalDate, localDateIn(timezone, this.now()));
    return {
      planId: plan._id.toHexString(),
      planWeek: week,
      days: await Promise.all(
        plan.days.map(async (d) => ({
          dayIndex: d.dayIndex,
          title: localize(d.title, locale),
          items: await Promise.all(d.items.map((it) => this.itemView(userId, it, week, locale))),
        })),
      ),
    };
  }
}
