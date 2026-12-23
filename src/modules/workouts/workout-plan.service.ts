import { generationView, type PlanGeneration } from '../../ai/generation/provenance.js';
import { Types } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import type { Goal } from '../../engine/vocab.js';
import {
  BUILDER_VERSION,
  buildPlan,
  incrementKg,
  type BuilderNote,
  type BuildResult,
} from '../../engine/workout/builder.js';
import type { ExerciseInfo } from '../../engine/workout/exercise.js';
import {
  addMuscleSets,
  dayMinutes,
  type PlanBody,
  type PlanDay,
  type PlanItem,
  type PlanScheduleEntry,
} from '../../engine/workout/plan.js';
import { localDateIn } from '../../engine/workout/session.js';
import {
  validatePlan,
  VALIDATOR_VERSION,
  type PlanValidation,
} from '../../engine/workout/validator.js';
import type { Muscle } from '../../engine/workout/vocab.js';
import type { TransactionRunner } from '../auth/auth.service.js';
import type { ExerciseLibrary } from './exercise-library.js';
import type { TrainingContext, TrainingContextService } from './training-context.js';
import { issueView, noteView } from './workout.messages.js';
import type {
  PlanSource,
  PlanStatus,
  WorkoutPlanDoc,
  WorkoutPlanModel,
} from './workout-plan.model.js';
import { memo } from '../../core/http/request-cache.js';

/** A plan as a client sends it (custom plans and edits). */
export interface PlanItemInput {
  itemId?: string | undefined;
  exerciseId: string;
  supersetGroup?: string | undefined;
  sets: number;
  repRange?: [number, number] | undefined;
  durationSecRange?: [number, number] | undefined;
  targetRpe?: number | undefined;
  restSec: number;
  startingLoadKg?: number | undefined;
  notes?: string | undefined;
}
export interface PlanDayInput {
  dayIndex: number;
  title: string;
  items: PlanItemInput[];
}
export interface PlanInput {
  name: string;
  goal?: Goal | undefined;
  weeks?: number | undefined;
  schedule: PlanScheduleEntry[];
  days: PlanDayInput[];
}

export const etagOf = (plan: Pick<WorkoutPlanDoc, 'version'>) => `"v${plan.version}"`;

type StoredDay = WorkoutPlanDoc['days'][number];

const toStoredDays = (days: readonly PlanDay[]): StoredDay[] =>
  days.map((d) => ({
    ...d,
    items: d.items.map((it) => ({ ...it, exerciseId: new Types.ObjectId(it.exerciseId) })),
  }));

const toEngineDays = (days: readonly StoredDay[]): PlanDay[] =>
  days.map((d) => ({
    ...d,
    items: d.items.map((it) => ({ ...it, exerciseId: it.exerciseId.toHexString() })),
  }));

export class WorkoutPlanService {
  constructor(
    private readonly deps: {
      model: WorkoutPlanModel;
      library: ExerciseLibrary;
      context: TrainingContextService;
      transaction: TransactionRunner;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private async load(userId: string, planId: string): Promise<WorkoutPlanDoc> {
    if (!Types.ObjectId.isValid(planId)) throw errors.notFound('Plan not found.');
    const plan = await this.deps.model
      .findOne({ _id: new Types.ObjectId(planId), userId: new Types.ObjectId(userId) })
      .lean<WorkoutPlanDoc>();
    if (!plan) throw errors.notFound('Plan not found.');
    return plan;
  }

  async activePlan(userId: string): Promise<WorkoutPlanDoc | null> {
    return memo(`active-plan:${userId}`, () =>
      this.deps.model
        .findOne({ userId: new Types.ObjectId(userId), status: 'active' })
        .lean<WorkoutPlanDoc>()
        .exec(),
    );
  }

  /** Builds the deterministic template plan for the user's profile and saves it as active. */
  async createFromTemplate(userId: string, locale: Locale) {
    const ctx = await this.deps.context.forUser(userId);
    const library = await this.deps.library.infos();
    const { plan, notes } = buildPlan(ctx.builder, library);
    const validation = validatePlan(plan, new Map(library.map((e) => [e.id, e])), ctx.validation);
    if (!validation.valid) {
      // A builder plan that fails validation means the library is missing content.
      throw errors.unavailable('The exercise library is not ready; try again later.');
    }
    const doc = await this.insertActive(userId, ctx, plan, 'template', notes);
    return this.view(doc, locale, ctx);
  }

  /** Saves a plan made by an AI generation job (model picks or its template fallback). */
  async saveGenerated(
    userId: string,
    ctx: TrainingContext,
    built: BuildResult,
    generation: PlanGeneration,
  ): Promise<WorkoutPlanDoc> {
    return this.insertActive(
      userId,
      ctx,
      built.plan,
      generation.mode === 'ai' ? 'ai' : 'template',
      built.notes,
      generation,
    );
  }

  /** Gives a newly onboarded user a starter plan, unless they already have one. */
  async ensureStarterPlan(userId: string): Promise<boolean> {
    const existing = await this.deps.model.exists({ userId: new Types.ObjectId(userId) });
    if (existing) return false;
    await this.createFromTemplate(userId, 'en');
    return true;
  }

  private async insertActive(
    userId: string,
    ctx: TrainingContext,
    plan: PlanBody,
    source: PlanSource,
    notes: BuilderNote[] = [],
    generation?: PlanGeneration,
  ): Promise<WorkoutPlanDoc> {
    const now = this.now();
    const uid = new Types.ObjectId(userId);
    return this.deps.transaction(async (session) => {
      await this.deps.model.updateMany(
        { userId: uid, status: 'active' },
        { $set: { status: 'archived', archivedAt: now }, $inc: { version: 1 } },
        { session },
      );
      const [created] = await this.deps.model.create(
        [
          {
            userId: uid,
            status: 'active',
            source,
            name: plan.name,
            goal: plan.goal,
            split: plan.split,
            startLocalDate: localDateIn(ctx.timezone, now),
            weeks: plan.weeks,
            schedule: plan.schedule,
            days: toStoredDays(plan.days),
            generation: {
              builderVersion: BUILDER_VERSION,
              validatorVersion: VALIDATOR_VERSION,
              notes,
              ...generation,
            },
            version: 1,
            activatedAt: now,
          },
        ],
        { session },
      );
      if (!created) throw new Error('plan insert returned nothing');
      return created.toObject() as WorkoutPlanDoc;
    });
  }

  /** Turns client input into a plan body, filling server-owned fields. */
  private normalise(
    input: PlanInput,
    library: ReadonlyMap<string, ExerciseInfo>,
    goal: Goal,
  ): PlanBody {
    const seenItemIds = new Set<string>();
    const days: PlanDay[] = input.days.map((d) => {
      const items: PlanItem[] = d.items.map((it, i) => {
        const ex = library.get(it.exerciseId);
        let itemId = it.itemId ?? `d${d.dayIndex}-${i + 1}`;
        while (seenItemIds.has(itemId)) itemId = `${itemId}x`;
        seenItemIds.add(itemId);
        const item: PlanItem = {
          itemId,
          exerciseId: it.exerciseId,
          order: i + 1,
          sets: it.sets,
          restSec: it.restSec,
          progression: progressionFor(ex),
        };
        if (it.supersetGroup) item.supersetGroup = it.supersetGroup;
        if (it.repRange) item.repRange = it.repRange;
        if (it.durationSecRange) item.durationSecRange = it.durationSecRange;
        if (it.targetRpe !== undefined) item.targetRpe = it.targetRpe;
        if (it.startingLoadKg !== undefined) item.startingLoadKg = it.startingLoadKg;
        if (it.notes) item.notes = { en: it.notes };
        return item;
      });
      return {
        dayIndex: d.dayIndex,
        title: { en: d.title },
        focus: 'custom',
        focusMuscles: focusMuscles(items, library),
        estimatedMinutes: dayMinutes(items, library),
        items,
      };
    });
    return {
      name: { en: input.name },
      goal: input.goal ?? goal,
      weeks: input.weeks ?? 6,
      split: 'custom',
      schedule: [...input.schedule].sort((a, b) => a.weekday - b.weekday),
      days,
    };
  }

  private static assertValid(validation: PlanValidation, locale: Locale) {
    if (validation.valid) return;
    throw new AppError(422, ErrorCode.PLAN_INVALID, {
      detail: 'The plan breaks one or more safety or structure rules.',
      errors: validation.errors.map((e) => ({
        path: `body.${e.path}`,
        code: e.code,
        message: issueView(e, locale).message,
      })),
    });
  }

  /** Saves a custom plan (validated by the same rules as template plans). */
  async createCustom(userId: string, input: PlanInput, activate: boolean, locale: Locale) {
    const ctx = await this.deps.context.forUser(userId);
    const library = await this.deps.library.infoMap();
    const plan = this.normalise(input, library, ctx.builder.goal);
    WorkoutPlanService.assertValid(validatePlan(plan, library, ctx.validation), locale);
    if (activate)
      return this.view(await this.insertActive(userId, ctx, plan, 'custom'), locale, ctx);
    const created = await this.deps.model.create({
      userId: new Types.ObjectId(userId),
      status: 'draft',
      source: 'custom',
      name: plan.name,
      goal: plan.goal,
      split: plan.split,
      startLocalDate: localDateIn(ctx.timezone, this.now()),
      weeks: plan.weeks,
      schedule: plan.schedule,
      days: toStoredDays(plan.days),
      generation: { validatorVersion: VALIDATOR_VERSION },
      version: 1,
    });
    return this.view(created.toObject(), locale, ctx);
  }

  /** Replaces a plan's content. `ifMatch` must be the plan's current ETag. */
  async update(
    userId: string,
    planId: string,
    ifMatch: string | undefined,
    input: Partial<PlanInput>,
    locale: Locale,
  ) {
    if (!ifMatch) {
      throw new AppError(428, ErrorCode.PRECONDITION_REQUIRED, {
        detail: 'Send If-Match with the ETag from your last read of this plan.',
      });
    }
    const current = await this.load(userId, planId);
    if (current.status === 'archived') throw errors.conflict('Archived plans cannot be edited.');
    if (etagOf(current) !== ifMatch) throw preconditionFailed();
    const ctx = await this.deps.context.forUser(userId);
    const library = await this.deps.library.infoMap();
    const days = input.days
      ? this.normalise({ name: '', schedule: [], days: input.days }, library, current.goal).days
      : toEngineDays(current.days);
    const plan: PlanBody = {
      name: input.name ? { en: input.name } : current.name,
      goal: input.goal ?? current.goal,
      weeks: input.weeks ?? current.weeks,
      split: input.days ? 'custom' : current.split,
      schedule: input.schedule
        ? [...input.schedule].sort((a, b) => a.weekday - b.weekday)
        : current.schedule,
      days,
    };
    WorkoutPlanService.assertValid(validatePlan(plan, library, ctx.validation), locale);
    const source: PlanSource =
      current.source === 'template'
        ? 'custom'
        : current.source === 'ai'
          ? 'ai_adjusted'
          : current.source;
    const updated = await this.deps.model
      .findOneAndUpdate(
        { _id: current._id, userId: current.userId, version: current.version },
        {
          $set: {
            name: plan.name,
            goal: plan.goal,
            weeks: plan.weeks,
            split: plan.split,
            schedule: plan.schedule,
            days: toStoredDays(plan.days),
            source,
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after' },
      )
      .lean<WorkoutPlanDoc>();
    if (!updated) throw preconditionFailed();
    return this.view(updated, locale, ctx);
  }

  async activate(userId: string, planId: string, locale: Locale) {
    const plan = await this.load(userId, planId);
    const ctx = await this.deps.context.forUser(userId);
    if (plan.status === 'active') return this.view(plan, locale, ctx);
    const library = await this.deps.library.infoMap();
    WorkoutPlanService.assertValid(
      validatePlan(
        { days: toEngineDays(plan.days), schedule: plan.schedule },
        library,
        ctx.validation,
      ),
      locale,
    );
    const now = this.now();
    const activated = await this.deps.transaction(async (session) => {
      await this.deps.model.updateMany(
        { userId: plan.userId, status: 'active' },
        { $set: { status: 'archived', archivedAt: now }, $inc: { version: 1 } },
        { session },
      );
      return this.deps.model
        .findOneAndUpdate(
          { _id: plan._id, userId: plan.userId },
          {
            $set: {
              status: 'active',
              activatedAt: now,
              startLocalDate: localDateIn(ctx.timezone, now),
            },
            $unset: { archivedAt: 1 },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session },
        )
        .lean<WorkoutPlanDoc>();
    });
    if (!activated) throw errors.notFound('Plan not found.');
    return this.view(activated, locale, ctx);
  }

  async remove(userId: string, planId: string): Promise<void> {
    const plan = await this.load(userId, planId);
    if (plan.status === 'active') {
      throw errors.conflict('Activate another plan before deleting the active one.');
    }
    await this.deps.model.deleteOne({ _id: plan._id, userId: plan.userId });
  }

  private static findItem(plan: WorkoutPlanDoc, itemId: string) {
    for (const day of plan.days) {
      const item = day.items.find((it) => it.itemId === itemId);
      if (item) return { day, item };
    }
    throw errors.notFound('Plan item not found.');
  }

  async alternatives(userId: string, planId: string, itemId: string, locale: Locale) {
    const plan = await this.load(userId, planId);
    const { item } = WorkoutPlanService.findItem(plan, itemId);
    const ctx = await this.deps.context.forUser(userId);
    const current = await this.deps.library.require(item.exerciseId.toHexString());
    return {
      current: this.deps.library.summary(current, locale),
      alternatives: await this.deps.library.alternatives(current, ctx.filter, locale),
    };
  }

  /** Swaps one exercise for another, adapting the target if the tracking type differs. */
  async swap(
    userId: string,
    planId: string,
    itemId: string,
    exerciseId: string,
    ifMatch: string | undefined,
    locale: Locale,
  ) {
    const plan = await this.load(userId, planId);
    if (plan.status === 'archived') throw errors.conflict('Archived plans cannot be edited.');
    if (ifMatch && etagOf(plan) !== ifMatch) throw preconditionFailed();
    WorkoutPlanService.findItem(plan, itemId);
    const ctx = await this.deps.context.forUser(userId);
    const library = await this.deps.library.infoMap();
    const next = library.get(exerciseId);
    if (!next) {
      throw errors.validation([{ path: 'body.exerciseId', message: 'unknown exercise' }]);
    }
    const days = toEngineDays(plan.days).map((d) => {
      const items = d.items.map((it) => (it.itemId === itemId ? retarget(it, next) : it));
      return {
        ...d,
        items,
        focusMuscles: d.focus === 'custom' ? focusMuscles(items, library) : d.focusMuscles,
        estimatedMinutes: dayMinutes(items, library),
      };
    });
    WorkoutPlanService.assertValid(
      validatePlan({ days, schedule: plan.schedule }, library, ctx.validation),
      locale,
    );
    const updated = await this.deps.model
      .findOneAndUpdate(
        { _id: plan._id, userId: plan.userId, version: plan.version },
        {
          $set: {
            days: toStoredDays(days),
            ...(plan.source === 'ai' ? { source: 'ai_adjusted' } : {}),
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after' },
      )
      .lean<WorkoutPlanDoc>();
    if (!updated) throw preconditionFailed();
    return this.view(updated, locale, ctx);
  }

  async list(
    userId: string,
    opts: { status?: PlanStatus | undefined; limit: number; cursor?: string | undefined },
    locale: Locale,
  ) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (opts.status) filter.status = opts.status;
    if (opts.cursor) {
      const { at, id } = decodeCursor(opts.cursor);
      filter.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: id } }];
    }
    const docs = await this.deps.model
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(opts.limit + 1)
      .lean<WorkoutPlanDoc[]>();
    const page = docs.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      items: page.map((p) => ({
        id: p._id.toHexString(),
        status: p.status,
        source: p.source,
        name: localize(p.name, locale),
        goal: p.goal,
        split: p.split,
        daysPerWeek: p.schedule.length,
        startLocalDate: p.startLocalDate,
        weeks: p.weeks,
        version: p.version,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      nextCursor:
        docs.length > opts.limit && last
          ? Buffer.from(`${last.createdAt.getTime()}.${last._id.toHexString()}`).toString(
              'base64url',
            )
          : null,
    };
  }

  async get(userId: string, planId: string, locale: Locale) {
    const plan = await this.load(userId, planId);
    return this.view(plan, locale, await this.deps.context.maybeForUser(userId));
  }

  async active(userId: string, locale: Locale) {
    const plan = await this.activePlan(userId);
    if (!plan) {
      throw new AppError(404, ErrorCode.NO_ACTIVE_PLAN, {
        detail:
          'You have no active workout plan. Create one from your profile or start a custom plan.',
      });
    }
    return this.view(plan, locale, await this.deps.context.maybeForUser(userId));
  }

  /** Plan with exercise summaries and a live validation against the user's current profile. */
  async view(plan: WorkoutPlanDoc, locale: Locale, ctx: TrainingContext | null) {
    const library = await this.deps.library.infoMap();
    const days = toEngineDays(plan.days);
    const validation = ctx
      ? validatePlan({ days, schedule: plan.schedule }, library, ctx.validation)
      : null;
    const exerciseView = async (id: string) => {
      const doc = await this.deps.library.byId(id);
      return doc ? this.deps.library.summary(doc, locale) : null;
    };
    return {
      id: plan._id.toHexString(),
      status: plan.status,
      source: plan.source,
      generation: generationView(plan.generation),
      name: localize(plan.name, locale),
      goal: plan.goal,
      split: plan.split,
      startLocalDate: plan.startLocalDate,
      weeks: plan.weeks,
      schedule: plan.schedule.map((s) => ({ weekday: s.weekday, dayIndex: s.dayIndex })),
      days: await Promise.all(
        days.map(async (d) => ({
          dayIndex: d.dayIndex,
          title: localize(d.title, locale),
          focus: d.focus,
          focusMuscles: d.focusMuscles,
          estimatedMinutes: d.estimatedMinutes,
          items: await Promise.all(
            d.items.map(async (it) => ({
              itemId: it.itemId,
              exerciseId: it.exerciseId,
              exercise: await exerciseView(it.exerciseId),
              order: it.order,
              supersetGroup: it.supersetGroup ?? null,
              sets: it.sets,
              repRange: it.repRange ?? null,
              durationSecRange: it.durationSecRange ?? null,
              targetRpe: it.targetRpe ?? null,
              restSec: it.restSec,
              startingLoadKg: it.startingLoadKg ?? null,
              notes: it.notes ? localize(it.notes, locale) : null,
              progression: {
                scheme: it.progression.scheme,
                incrementKg: it.progression.incrementKg ?? null,
              },
            })),
          ),
        })),
      ),
      notes: ((plan.generation?.notes ?? []) as BuilderNote[]).map((n) => noteView(n, locale)),
      validation: validation
        ? {
            valid: validation.valid,
            errors: validation.errors.map((e) => issueView(e, locale)),
            warnings: validation.warnings.map((w) => issueView(w, locale)),
            weeklyMuscleSets: validation.weeklyMuscleSets,
          }
        : null,
      version: plan.version,
      etag: etagOf(plan),
      activatedAt: plan.activatedAt ?? null,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    };
  }

  /** Account deletion: remove every plan. */
  async deleteForUser(userId: string): Promise<void> {
    await this.deps.model.deleteMany({ userId: new Types.ObjectId(userId) });
  }
}

export type PlanView = Awaited<ReturnType<WorkoutPlanService['view']>>;

const preconditionFailed = () =>
  new AppError(412, ErrorCode.PRECONDITION_FAILED, {
    detail: 'The plan changed since you loaded it. Reload and try again.',
  });

function progressionFor(ex: ExerciseInfo | undefined): PlanItem['progression'] {
  if (!ex) return { scheme: 'none' };
  if (ex.trackingType === 'weight_reps')
    return { scheme: 'double_progression', incrementKg: incrementKg(ex) };
  if (ex.trackingType === 'reps') return { scheme: 'double_progression' };
  return { scheme: 'time' };
}

/** Adapts an item's targets to a different exercise (keeps sets and rest). */
function retarget(item: PlanItem, ex: ExerciseInfo): PlanItem {
  const timed = ex.trackingType === 'time' || ex.trackingType === 'distance_time';
  const next: PlanItem = {
    ...item,
    exerciseId: ex.id,
    progression: progressionFor(ex),
  };
  delete next.startingLoadKg;
  if (timed) {
    delete next.repRange;
    next.durationSecRange ??= ex.trackingType === 'distance_time' ? [300, 600] : [30, 45];
  } else {
    delete next.durationSecRange;
    next.repRange ??= [8, 12];
  }
  return next;
}

function focusMuscles(
  items: readonly PlanItem[],
  library: ReadonlyMap<string, ExerciseInfo>,
): Muscle[] {
  const sets: Partial<Record<Muscle, number>> = {};
  for (const it of items) {
    const ex = library.get(it.exerciseId);
    if (ex) addMuscleSets(sets, ex, it.sets);
  }
  return (Object.entries(sets) as [Muscle, number][])
    .filter(([m]) => m !== 'cardio')
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([m]) => m);
}

function decodeCursor(cursor: string): { at: Date; id: Types.ObjectId } {
  const [ms, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
  const at = new Date(Number(ms));
  if (!id || !Types.ObjectId.isValid(id) || Number.isNaN(at.getTime())) {
    throw errors.validation([{ path: 'query.cursor', message: 'invalid cursor' }]);
  }
  return { at, id: new Types.ObjectId(id) };
}
