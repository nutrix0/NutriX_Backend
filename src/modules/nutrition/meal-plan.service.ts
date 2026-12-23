import { PLANNER_VERSION } from '../../engine/nutrition/planner.js';
import { Types } from 'mongoose';
import { generationView, type PlanGeneration } from '../../ai/generation/provenance.js';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import type { Logger } from '../../core/logger.js';
import {
  buildMealPlan,
  servingOf,
  type MealPlanBody,
  type MealPlanResult,
  type PlannedItem,
} from '../../engine/nutrition/planner.js';
import { buildShoppingList } from '../../engine/nutrition/shopping.js';
import {
  applyMealSwap,
  mealSwapCandidates,
  PlanEditError,
  rescaleMealItem,
} from '../../engine/nutrition/swap.js';
import {
  validateMealPlan,
  type MealPlanIssue,
  type MealPlanValidation,
} from '../../engine/nutrition/validator.js';
import type { MealSlot } from '../../engine/nutrition/vocab.js';
import { addDays, localDateIn, weekdayOf } from '../../engine/workout/session.js';
import type { TransactionRunner } from '../auth/auth.service.js';
import type { WorkoutPlanModel } from '../workouts/workout-plan.model.js';
import type { DietContext, DietContextService } from './diet-context.js';
import type { MealPlanDoc, MealPlanModel, MealPlanSource } from './meal-plan.model.js';
import { mealIssueView, plannerNoteView, SLOT_NAMES } from './nutrition.messages.js';
import { nutrientsView, type NutritionLibrary } from './nutrition-library.js';

export const mealEtagOf = (plan: Pick<MealPlanDoc, 'version'>) => `"v${plan.version}"`;

/** Validation errors that mean the plan must never be shown or saved (a bug, not a fit problem). */
export const BLOCKING_ERRORS: ReadonlySet<string> = new Set([
  'item_unknown',
  'item_unsafe',
  'serving_unknown',
  'quantity_invalid',
]);

export interface MealAt {
  localDate: string;
  slot: MealSlot;
  itemIndex: number;
}

/** Monday of the week containing `localDate`. */
export const mondayOf = (localDate: string) =>
  addDays(localDate, -((weekdayOf(localDate) + 6) % 7));

const toBody = (plan: MealPlanDoc): MealPlanBody => ({
  weekStart: plan.weekStart,
  days: plan.days.map((d) => ({
    localDate: d.localDate,
    weekday: d.weekday,
    training: d.training,
    totals: d.totals,
    delta: d.delta,
    meals: d.meals.map((m) => ({
      slot: m.slot,
      targetKcal: m.targetKcal,
      totals: m.totals,
      items: m.items.map((it) => ({
        itemId: it.itemId.toHexString(),
        kind: it.kind,
        servingKey: it.servingKey,
        quantity: it.quantity,
        grams: it.grams,
        nutrients: it.nutrients,
      })),
    })),
  })),
});

const toStoredDays = (body: MealPlanBody) =>
  body.days.map((d) => ({
    ...d,
    meals: d.meals.map((m) => ({
      ...m,
      items: m.items.map((it) => ({ ...it, itemId: new Types.ObjectId(it.itemId) })),
    })),
  }));

const adjusted = (source: MealPlanSource): MealPlanSource =>
  source === 'ai' || source === 'ai_adjusted' ? 'ai_adjusted' : 'template_adjusted';

const preconditionFailed = () =>
  new AppError(412, ErrorCode.PRECONDITION_FAILED, {
    detail: 'The meal plan changed since you loaded it. Reload and try again.',
  });

export class MealPlanService {
  constructor(
    private readonly deps: {
      model: MealPlanModel;
      library: NutritionLibrary;
      context: DietContextService;
      workoutPlans: WorkoutPlanModel;
      transaction: TransactionRunner;
      logger?: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  weekStartFor(timezone: string): string {
    return mondayOf(localDateIn(timezone, this.now()));
  }

  private async load(userId: string, planId: string): Promise<MealPlanDoc> {
    if (!Types.ObjectId.isValid(planId)) throw errors.notFound('Meal plan not found.');
    const plan = await this.deps.model
      .findOne({ _id: new Types.ObjectId(planId), userId: new Types.ObjectId(userId) })
      .lean<MealPlanDoc>();
    if (!plan) throw errors.notFound('Meal plan not found.');
    return plan;
  }

  private activeDoc(userId: string) {
    return this.deps.model
      .findOne({ userId: new Types.ObjectId(userId), status: 'active' })
      .lean<MealPlanDoc>();
  }

  private async trainingWeekdays(userId: string): Promise<number[]> {
    const plan = await this.deps.workoutPlans
      .findOne({ userId: new Types.ObjectId(userId), status: 'active' })
      .select('schedule')
      .lean<{ schedule?: { weekday: number }[] } | null>();
    return (plan?.schedule ?? []).map((s) => s.weekday);
  }

  /** Builds this week's plan from the template rules and makes it active (archiving the old one). */
  private async build(
    userId: string,
    ctx: DietContext,
    weekStart: string,
    attempt: number,
    generation?: PlanGeneration,
  ): Promise<MealPlanDoc> {
    await this.deps.library.assertReady();
    const items = await this.deps.library.items();
    const result = buildMealPlan({
      profile: ctx.profile,
      targets: ctx.targets,
      library: items,
      weekStart,
      seed: attempt ? `${userId}:${weekStart}:${attempt}` : `${userId}:${weekStart}`,
      trainingWeekdays: await this.trainingWeekdays(userId),
    });
    const validation = validateMealPlan(
      result,
      ctx.profile,
      ctx.targets,
      await this.deps.library.map(),
    );
    const blocking = validation.errors.filter((e) => BLOCKING_ERRORS.has(e.code));
    if (blocking.length) {
      this.deps.logger?.error(
        { userId, weekStart, errors: blocking },
        'generated meal plan failed validation',
      );
      throw new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, {
        detail: 'A meal plan could not be prepared right now. Please try again later.',
      });
    }
    return this.insertActive(userId, ctx, result, 'template', attempt > 0, generation);
  }

  private async insertActive(
    userId: string,
    ctx: DietContext,
    body: MealPlanBody & { plannerVersion: string; notes: MealPlanDoc['notes'] },
    source: MealPlanSource,
    replaceSameWeek: boolean,
    generation?: PlanGeneration,
  ): Promise<MealPlanDoc> {
    const uid = new Types.ObjectId(userId);
    try {
      return await this.deps.transaction(async (session) => {
        if (!replaceSameWeek) {
          // A concurrent request may have built this week's plan already: keep it.
          const existing = await this.deps.model
            .findOne({ userId: uid, status: 'active', weekStart: body.weekStart })
            .session(session)
            .lean<MealPlanDoc>();
          if (existing) return existing;
        }
        await this.deps.model.updateMany(
          { userId: uid, status: 'active' },
          { $set: { status: 'archived' }, $inc: { version: 1 } },
          { session },
        );
        const [created] = await this.deps.model.create(
          [
            {
              userId: uid,
              status: 'active',
              source,
              weekStart: body.weekStart,
              days: toStoredDays(body),
              targets: {
                kcal: ctx.targets.kcal,
                proteinG: ctx.targets.proteinG,
                carbsG: ctx.targets.carbsG,
                fatG: ctx.targets.fatG,
                fibreG: ctx.targets.fibreG,
              },
              targetsComputedAt: ctx.targetsComputedAt,
              notes: body.notes,
              plannerVersion: body.plannerVersion,
              ...(generation ? { generation } : {}),
              version: 1,
            },
          ],
          { session },
        );
        if (!created) throw new Error('meal plan insert returned nothing');
        return created.toObject() as MealPlanDoc;
      });
    } catch (err) {
      // Two requests built the same week at once: the other one won; use its plan.
      const active = await this.activeDoc(userId);
      if (active && active.weekStart === body.weekStart) return active;
      throw err;
    }
  }

  /** This week's plan (user's time zone, weeks start Monday), created on first use each week. */
  async current(userId: string, locale: Locale) {
    const ctx = await this.deps.context.forUser(userId);
    const weekStart = this.weekStartFor(ctx.timezone);
    const active = await this.activeDoc(userId);
    const plan =
      active?.weekStart === weekStart ? active : await this.build(userId, ctx, weekStart, 0);
    return this.view(plan, locale, ctx);
  }

  /** For the onboarding hook: creates this week's plan if there is none. */
  async ensureCurrentPlan(userId: string): Promise<boolean> {
    const ctx = await this.deps.context.forUser(userId);
    const weekStart = this.weekStartFor(ctx.timezone);
    const active = await this.activeDoc(userId);
    if (active?.weekStart === weekStart) return false;
    await this.build(userId, ctx, weekStart, 0);
    return true;
  }

  /** What a planner run for this week needs (used by AI generation). */
  async planningInputs(userId: string, ctx: DietContext) {
    await this.deps.library.assertReady();
    return {
      weekStart: this.weekStartFor(ctx.timezone),
      items: await this.deps.library.items(),
      library: await this.deps.library.map(),
      trainingWeekdays: await this.trainingWeekdays(userId),
    };
  }

  /** Saves a generated plan as this week's active plan (replacing the current one). */
  async saveGenerated(
    userId: string,
    ctx: DietContext,
    result: MealPlanResult,
    generation: PlanGeneration,
  ): Promise<MealPlanDoc> {
    return this.insertActive(userId, ctx, result, 'ai', true, generation);
  }

  /** The template plan, as the fallback of a generation job. */
  async saveTemplate(userId: string, ctx: DietContext, generation: PlanGeneration) {
    const weekStart = this.weekStartFor(ctx.timezone);
    const attempt = await this.deps.model.countDocuments({
      userId: new Types.ObjectId(userId),
      weekStart,
    });
    return this.build(userId, ctx, weekStart, attempt, generation);
  }

  /** A fresh plan for this week (different dishes; same rules). */
  async regenerate(userId: string, locale: Locale) {
    const ctx = await this.deps.context.forUser(userId);
    const weekStart = this.weekStartFor(ctx.timezone);
    const attempt = await this.deps.model.countDocuments({
      userId: new Types.ObjectId(userId),
      weekStart,
    });
    return this.view(await this.build(userId, ctx, weekStart, attempt), locale, ctx);
  }

  async get(userId: string, planId: string, locale: Locale) {
    const plan = await this.load(userId, planId);
    return this.view(plan, locale, await this.deps.context.forUser(userId));
  }

  async day(userId: string, planId: string, localDate: string, locale: Locale) {
    const plan = await this.load(userId, planId);
    const view = await this.view(plan, locale, await this.deps.context.forUser(userId));
    const day = view.days.find((d) => d.localDate === localDate);
    if (!day) throw errors.notFound('That date is not in this meal plan.');
    return {
      planId: view.id,
      etag: view.etag,
      version: view.version,
      display: view.display,
      targets: view.targets,
      ...day,
    };
  }

  async list(userId: string, opts: { limit: number; cursor?: string | undefined }) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (opts.cursor) {
      const [at, id] = Buffer.from(opts.cursor, 'base64url').toString().split('.');
      if (at && id && Types.ObjectId.isValid(id)) {
        const date = new Date(Number(at));
        filter.$or = [
          { createdAt: { $lt: date } },
          { createdAt: date, _id: { $lt: new Types.ObjectId(id) } },
        ];
      }
    }
    const docs = await this.deps.model
      .find(filter, { days: 0 })
      .sort({ createdAt: -1, _id: -1 })
      .limit(opts.limit + 1)
      .lean<Omit<MealPlanDoc, 'days'>[]>();
    const page = docs.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      items: page.map((p) => ({
        id: p._id.toHexString(),
        status: p.status,
        source: p.source,
        weekStart: p.weekStart,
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

  private static locate(body: MealPlanBody, at: MealAt): PlannedItem {
    const meal = body.days
      .find((d) => d.localDate === at.localDate)
      ?.meals.find((m) => m.slot === at.slot);
    const item = meal?.items[at.itemIndex];
    if (!item) throw errors.notFound('That meal item is not in this plan.');
    return item;
  }

  private static excludeIds(body: MealPlanBody, at: MealAt): string[] {
    const meal = body.days
      .find((d) => d.localDate === at.localDate)
      ?.meals.find((m) => m.slot === at.slot);
    return (meal?.items ?? []).map((i) => i.itemId);
  }

  private async candidates(plan: MealPlanDoc, ctx: DietContext, at: MealAt, limit: number) {
    const body = toBody(plan);
    const original = MealPlanService.locate(body, at);
    const originalItem = await this.deps.library.byId(original.itemId);
    if (!originalItem) return { body, original, list: [] };
    const list = mealSwapCandidates(original, originalItem, {
      profile: ctx.profile,
      slot: at.slot,
      library: await this.deps.library.items(),
      excludeIds: MealPlanService.excludeIds(body, at),
      limit,
    });
    return { body, original, list };
  }

  /** Swap candidates with similar energy and protein, best first (no AI involved). */
  async alternatives(userId: string, planId: string, at: MealAt, locale: Locale) {
    const plan = await this.load(userId, planId);
    const ctx = await this.deps.context.forUser(userId);
    const { original, list } = await this.candidates(plan, ctx, at, 10);
    const originalItem = await this.deps.library.byId(original.itemId);
    return {
      original: originalItem ? this.itemView(original, ctx, at.itemIndex) : null,
      alternatives: list.map((c) => ({
        ...this.itemView(c.planned, ctx, at.itemIndex),
        item: this.deps.library.summary(c.item, locale, ctx.display),
        kcalDeltaPct: ctx.display.showCalorieNumbers ? Math.round(c.kcalDeltaPct * 10) / 10 : null,
        proteinDeltaG: Math.round(c.proteinDeltaG * 10) / 10,
      })),
    };
  }

  private static requireIfMatch(plan: MealPlanDoc, ifMatch: string | undefined) {
    if (!ifMatch) {
      throw new AppError(428, ErrorCode.PRECONDITION_REQUIRED, {
        detail: 'Send If-Match with the ETag from your last read of this meal plan.',
      });
    }
    if (mealEtagOf(plan) !== ifMatch) throw preconditionFailed();
    if (plan.status !== 'active') {
      throw new AppError(409, ErrorCode.CONFLICT, {
        detail: 'Only the active meal plan can be changed.',
      });
    }
  }

  private async save(plan: MealPlanDoc, body: MealPlanBody): Promise<MealPlanDoc> {
    const saved = await this.deps.model
      .findOneAndUpdate(
        { _id: plan._id, userId: plan.userId, version: plan.version },
        { $set: { days: toStoredDays(body), source: adjusted(plan.source) }, $inc: { version: 1 } },
        { returnDocument: 'after' },
      )
      .lean<MealPlanDoc>();
    if (!saved) throw preconditionFailed();
    return saved;
  }

  private async assertEditable(body: MealPlanBody, ctx: DietContext, locale: Locale) {
    const validation = validateMealPlan(
      body,
      ctx.profile,
      ctx.targets,
      await this.deps.library.map(),
    );
    if (validation.valid) return;
    const nameOf = await this.deps.library.nameResolver(locale);
    throw new AppError(422, ErrorCode.MEAL_PLAN_INVALID, {
      detail: 'That change breaks a safety rule for your plan.',
      errors: validation.errors.map((e) => ({
        path: `body.${e.path}`,
        code: e.code,
        message: this.issueMessage(e, locale, ctx, nameOf),
      })),
    });
  }

  /** Replaces one item with one of its alternatives (If-Match required). */
  async swap(
    userId: string,
    planId: string,
    at: MealAt,
    itemId: string,
    ifMatch: string | undefined,
    locale: Locale,
  ) {
    const plan = await this.load(userId, planId);
    MealPlanService.requireIfMatch(plan, ifMatch);
    const ctx = await this.deps.context.forUser(userId);
    const { body, list } = await this.candidates(plan, ctx, at, 200);
    const choice = list.find((c) => c.item.id === itemId);
    if (!choice) {
      const item = await this.deps.library.byId(itemId);
      const reasons = item ? this.deps.library.reasons(item, ctx.profile, locale) : [];
      throw new AppError(422, ErrorCode.MEAL_PLAN_INVALID, {
        detail: reasons.length
          ? reasons.map((r) => r.message).join(' ')
          : 'Choose one of the suggested alternatives for this meal.',
        errors: [
          {
            path: 'body.itemId',
            code: reasons.length ? 'item_unsafe' : 'not_an_alternative',
            message: 'not a valid alternative',
          },
        ],
      });
    }
    let next: MealPlanBody;
    try {
      next = applyMealSwap(body, at, choice.planned, ctx.targets);
    } catch (err) {
      if (err instanceof PlanEditError) throw errors.notFound(err.message);
      throw err;
    }
    await this.assertEditable(next, ctx, locale);
    return this.view(await this.save(plan, next), locale, ctx);
  }

  /** Changes the portion of one item (If-Match required). */
  async portion(
    userId: string,
    planId: string,
    at: MealAt,
    change: { quantity: number; servingKey?: string | undefined },
    ifMatch: string | undefined,
    locale: Locale,
  ) {
    const plan = await this.load(userId, planId);
    MealPlanService.requireIfMatch(plan, ifMatch);
    const ctx = await this.deps.context.forUser(userId);
    const body = toBody(plan);
    MealPlanService.locate(body, at);
    let next: MealPlanBody;
    try {
      next = rescaleMealItem(
        body,
        at,
        {
          quantity: change.quantity,
          ...(change.servingKey ? { servingKey: change.servingKey } : {}),
        },
        await this.deps.library.map(),
        ctx.targets,
      );
    } catch (err) {
      if (err instanceof PlanEditError) {
        throw errors.validation([{ path: 'body', message: err.message }]);
      }
      throw err;
    }
    await this.assertEditable(next, ctx, locale);
    return this.view(await this.save(plan, next), locale, ctx);
  }

  /** Raw ingredients for the plan (or a date range of it), grouped by category. */
  async shoppingList(
    userId: string,
    planId: string,
    range: { from?: string | undefined; to?: string | undefined },
    locale: Locale,
  ) {
    const plan = await this.load(userId, planId);
    const days = plan.days.filter(
      (d) => (!range.from || d.localDate >= range.from) && (!range.to || d.localDate <= range.to),
    );
    const list = buildShoppingList(toBody({ ...plan, days }), await this.deps.library.map());
    return {
      planId: plan._id.toHexString(),
      from: days[0]?.localDate ?? null,
      to: days.at(-1)?.localDate ?? null,
      days: days.length,
      groups: list.groups.map((g) => ({
        category: g.category,
        items: g.items.map((i) => ({
          foodId: i.foodId,
          slug: i.slug,
          name: localize(i.name, locale),
          grams: i.grams,
        })),
      })),
    };
  }

  private issueMessage(
    issue: MealPlanIssue,
    locale: Locale,
    ctx: DietContext,
    nameOf: (slug: string) => string | undefined,
  ): string {
    if (!ctx.display.showCalorieNumbers && issue.code === 'day_below_floor') {
      return locale === 'hi'
        ? 'इस दिन आपके लिए खाना बहुत कम है; मात्रा बढ़ाएँ।'
        : 'This day has too little food for you; increase the portions.';
    }
    return mealIssueView(issue, locale, nameOf).message;
  }

  private itemView(it: PlannedItem, ctx: DietContext, index: number) {
    return {
      index,
      itemId: it.itemId,
      kind: it.kind,
      servingKey: it.servingKey,
      quantity: it.quantity,
      grams: it.grams,
      nutrients: nutrientsView(it.nutrients, ctx.display),
    };
  }

  async view(plan: MealPlanDoc, locale: Locale, ctx: DietContext) {
    const library = await this.deps.library.map();
    const nameOf = await this.deps.library.nameResolver(locale);
    const body = toBody(plan);
    const validation: MealPlanValidation = validateMealPlan(
      body,
      ctx.profile,
      ctx.targets,
      library,
    );
    const show = ctx.display.showCalorieNumbers;
    const issues = (list: MealPlanIssue[]) =>
      list
        .filter((i) => show || i.code !== 'day_kcal_off_target')
        .map((i) => ({
          code: i.code,
          path: i.path,
          message: this.issueMessage(i, locale, ctx, nameOf),
        }));
    const computedAt = plan.targetsComputedAt ?? plan.createdAt;
    return {
      id: plan._id.toHexString(),
      status: plan.status,
      source: plan.source,
      weekStart: plan.weekStart,
      weekEnd: addDays(plan.weekStart, 6),
      version: plan.version,
      etag: mealEtagOf(plan),
      plannerVersion: plan.plannerVersion,
      generation: generationView(plan.generation),
      // Out of date when targets changed since it was built, or when an unedited template plan came
      // from an older planner (e.g. before sodium-aware planning in 1.1.0).
      stale:
        ctx.targetsComputedAt.getTime() > new Date(computedAt).getTime() ||
        (plan.source === 'template' && plan.plannerVersion !== PLANNER_VERSION),
      display: ctx.display,
      targets: {
        kcal: show ? plan.targets.kcal : null,
        proteinG: plan.targets.proteinG,
        carbsG: plan.targets.carbsG,
        fatG: plan.targets.fatG,
        fibreG: plan.targets.fibreG,
        waterMl: ctx.display.showWaterTarget ? ctx.targets.waterMl : null,
      },
      days: body.days.map((d) => ({
        localDate: d.localDate,
        weekday: d.weekday,
        training: d.training,
        totals: nutrientsView(d.totals, ctx.display),
        delta: { kcal: show ? d.delta.kcal : null, proteinG: d.delta.proteinG },
        meals: d.meals.map((m) => ({
          slot: m.slot,
          name: localize(SLOT_NAMES[m.slot], locale),
          targetKcal: show ? m.targetKcal : null,
          totals: nutrientsView(m.totals, ctx.display),
          items: m.items.map((it, index) => {
            const item = library.get(it.itemId);
            const serving = item ? servingOf(item, it.servingKey) : undefined;
            return {
              ...this.itemView(it, ctx, index),
              slug: item?.slug ?? null,
              name: item ? localize(item.name, locale) : null,
              servingLabel: serving ? localize(serving.label, locale) : null,
              role: item?.kind === 'recipe' ? item.role : null,
            };
          }),
        })),
      })),
      validation: {
        valid: validation.valid,
        errors: issues(validation.errors),
        warnings: issues(validation.warnings),
      },
      notes: plan.notes
        .filter((n) => show || n.code !== 'day_kcal_off_target')
        .map((n) => {
          const v = plannerNoteView(n, locale);
          return {
            code: v.code,
            localDate: v.localDate ?? null,
            slot: v.slot ?? null,
            message: v.message,
          };
        }),
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    };
  }

  async deleteForUser(userId: string): Promise<void> {
    await this.deps.model.deleteMany({ userId: new Types.ObjectId(userId) });
  }
}

export type MealPlanView = Awaited<ReturnType<MealPlanService['view']>>;
