import { Types } from 'mongoose';
import { z } from 'zod';
import { ACTIVITY_LEVELS, GOALS, MEAL_SLOTS } from '../../engine/index.js';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import type { MealPlanService } from '../nutrition/meal-plan.service.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { PreviewOverrides, TargetsService } from '../targets/targets.service.js';
import type { WorkoutPlanService } from '../workouts/workout-plan.service.js';
import { LocalDate, ObjectIdString } from '../workouts/workout.schemas.js';
import {
  PROPOSAL_TTL_DAYS,
  type CoachProposalDoc,
  type CoachProposalModel,
  type ProposalStatus,
} from './coach.models.js';

// ----- What the model may propose (also the `propose_plan_change` tool input) -----------------

export const TargetsChange = z
  .object({
    kind: z.literal('targets'),
    goal: z.enum(GOALS).optional(),
    targetWeightKg: z
      .number()
      .min(30)
      .max(300)
      .nullable()
      .optional()
      .describe('New target weight in kg; null removes it'),
    activityLevel: z.enum(ACTIVITY_LEVELS).optional(),
  })
  .strict()
  .refine(
    (c) => c.goal !== undefined || c.targetWeightKg !== undefined || c.activityLevel !== undefined,
    { error: 'change at least one of goal, targetWeightKg, activityLevel' },
  );

export const MealSwapChange = z
  .object({
    kind: z.literal('meal_swap'),
    date: LocalDate.describe("A date in this week's meal plan"),
    slot: z.enum(MEAL_SLOTS),
    itemIndex: z.number().int().min(0).max(5).describe('Position of the item in that meal'),
    newItemId: ObjectIdString.describe('Food or recipe id to put in its place'),
  })
  .strict();

export const ExerciseSwapChange = z
  .object({
    kind: z.literal('exercise_swap'),
    planItemId: z.string().min(1).max(64).describe('itemId from get_workout_plan'),
    newExerciseId: ObjectIdString.describe('Exercise id to put in its place'),
  })
  .strict();

export const PlanChangeInput = z.discriminatedUnion('kind', [
  TargetsChange,
  MealSwapChange,
  ExerciseSwapChange,
]);
export type PlanChangeInput = z.infer<typeof PlanChangeInput>;

/** A proposal the engines refused, with what the model can use to try again. */
export class ProposalRejected extends Error {
  override readonly name = 'ProposalRejected';
  constructor(
    message: string,
    readonly hint?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface ProposalOrigin {
  conversationId: string;
  messageId: string;
}

const DECIDED: readonly ProposalStatus[] = ['accepted', 'rejected', 'expired', 'stale'];
/** Errors from re-validation that mean "the plan moved on", not a server fault. */
const STALE_STATUSES = new Set([400, 404, 409, 412, 422, 428]);

export function proposalView(p: CoachProposalDoc) {
  return {
    id: p._id.toHexString(),
    conversationId: p.conversationId.toHexString(),
    messageId: p.messageId.toHexString(),
    kind: p.kind,
    status: p.status === 'applying' ? ('pending' as const) : p.status,
    change: p.change,
    preview: p.preview,
    reason: p.reason,
    expiresAt: p.expiresAt,
    decidedAt: p.decidedAt,
    staleReason: p.staleReason ?? null,
    createdAt: p.createdAt,
  };
}
export type ProposalView = ReturnType<typeof proposalView>;

/**
 * Coach proposals: the model suggests, the engines validate, the user decides. Nothing is
 * applied until the user accepts; accepting re-validates through the same services the app
 * uses (meal and workout swaps with their optimistic-concurrency checks, profile updates that
 * recompute targets).
 */
export class CoachProposalService {
  constructor(
    private readonly deps: {
      model: CoachProposalModel;
      targets: TargetsService;
      profiles: ProfileService;
      mealPlans: MealPlanService;
      workoutPlans: WorkoutPlanService;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  // ----- Creating (from the propose_plan_change tool) -------------------------------------------

  /** Validates a change with the engines and stores it as pending. Throws ProposalRejected. */
  async propose(
    userId: string,
    origin: ProposalOrigin,
    change: PlanChangeInput,
    reason: string,
    locale: Locale,
  ): Promise<ProposalView> {
    const checked = await this.check(userId, change, locale);
    // Plain JSON (no undefined fields) so equal changes compare equal in the duplicate check.
    checked.change = JSON.parse(JSON.stringify(checked.change)) as Record<string, unknown>;
    const uid = new Types.ObjectId(userId);
    // The same suggestion twice stays one card.
    const existing = await this.deps.model
      .findOne({
        userId: uid,
        status: 'pending',
        kind: change.kind,
        change: checked.change,
        expiresAt: { $gt: this.now() },
      })
      .lean<CoachProposalDoc>();
    if (existing) return proposalView(existing);
    const now = this.now();
    const doc = await this.deps.model.create({
      userId: uid,
      conversationId: new Types.ObjectId(origin.conversationId),
      messageId: new Types.ObjectId(origin.messageId),
      kind: change.kind,
      change: checked.change,
      preview: checked.preview,
      reason: reason.slice(0, 300),
      status: 'pending',
      expiresAt: new Date(now.getTime() + PROPOSAL_TTL_DAYS * 86_400_000),
      decidedAt: null,
    });
    return proposalView(doc.toObject<CoachProposalDoc>());
  }

  private async check(
    userId: string,
    change: PlanChangeInput,
    locale: Locale,
  ): Promise<{ change: Record<string, unknown>; preview: Record<string, unknown> }> {
    switch (change.kind) {
      case 'targets':
        return this.checkTargets(userId, change, locale);
      case 'meal_swap':
        return this.checkMealSwap(userId, change, locale);
      case 'exercise_swap':
        return this.checkExerciseSwap(userId, change, locale);
    }
  }

  private static overrides(change: z.infer<typeof TargetsChange>): PreviewOverrides {
    return {
      ...(change.goal !== undefined || change.targetWeightKg !== undefined
        ? {
            goal: {
              ...(change.goal !== undefined ? { goal: change.goal } : {}),
              ...(change.targetWeightKg !== undefined
                ? { targetWeightKg: change.targetWeightKg }
                : {}),
            },
          }
        : {}),
      ...(change.activityLevel !== undefined
        ? { activity: { activityLevel: change.activityLevel } }
        : {}),
    };
  }

  private async previewTargets(
    userId: string,
    change: z.infer<typeof TargetsChange>,
    locale: Locale,
  ) {
    try {
      return await this.deps.targets.preview(
        userId,
        CoachProposalService.overrides(change),
        locale,
      );
    } catch (err) {
      if (err instanceof AppError && err.status < 500) {
        throw new ProposalRejected(
          [err.detail ?? err.message, ...(err.errors ?? []).map((e) => `${e.path}: ${e.message}`)]
            .filter(Boolean)
            .join(' '),
        );
      }
      throw err;
    }
  }

  private async checkTargets(
    userId: string,
    change: z.infer<typeof TargetsChange>,
    locale: Locale,
  ) {
    const preview = await this.previewTargets(userId, change, locale);
    const show = preview.targets.display.showCalorieNumbers;
    const changes = preview.changes;
    if (
      changes &&
      Object.values(changes).every((v) => v === 0) &&
      preview.current?.inputs.goal === preview.inputs.goal &&
      preview.current.inputs.targetWeightKg === preview.inputs.targetWeightKg
    ) {
      throw new ProposalRejected('That is the same as the current targets; nothing would change.');
    }
    return {
      change: { ...change } as Record<string, unknown>,
      preview: {
        goal: preview.inputs.goal,
        activityLevel: preview.inputs.activityLevel,
        targetWeightKg: preview.inputs.targetWeightKg ?? null,
        next: {
          calories: show ? preview.targets.energy.calories : null,
          proteinG: preview.targets.macros.proteinG,
          carbsG: preview.targets.macros.carbsG,
          fatG: preview.targets.macros.fatG,
          waterMl: preview.targets.waterMl,
          weeklyWeightChangeKg: preview.targets.energy.weeklyWeightChangeKg,
        },
        changes: changes ? { ...changes, calories: show ? changes.calories : null } : null,
      },
    };
  }

  private async checkMealSwap(
    userId: string,
    change: z.infer<typeof MealSwapChange>,
    locale: Locale,
  ) {
    const plan = await this.deps.mealPlans.current(userId, locale);
    const day = plan.days.find((d) => d.localDate === change.date);
    if (!day) {
      throw new ProposalRejected(`${change.date} is not in this week's meal plan.`, {
        planDates: plan.days.map((d) => d.localDate),
      });
    }
    const meal = day.meals.find((m) => m.slot === change.slot);
    const current = meal?.items[change.itemIndex];
    if (!meal || !current) {
      throw new ProposalRejected('That meal item does not exist in the plan.', {
        meals: day.meals.map((m) => ({
          slot: m.slot,
          items: m.items.map((it) => ({ index: it.index, itemId: it.itemId, name: it.name })),
        })),
      });
    }
    const at = { localDate: change.date, slot: change.slot, itemIndex: change.itemIndex };
    const options = await this.deps.mealPlans.alternatives(userId, plan.id, at, locale);
    const pick = options.alternatives.find((a) => a.itemId === change.newItemId);
    if (!pick) {
      throw new ProposalRejected(
        'That item is not one of the safe alternatives for this meal. Choose one of these.',
        {
          alternatives: options.alternatives.slice(0, 6).map((a) => ({
            itemId: a.itemId,
            name: a.item.name,
          })),
        },
      );
    }
    return {
      change: {
        kind: 'meal_swap',
        planId: plan.id,
        date: change.date,
        slot: change.slot,
        itemIndex: change.itemIndex,
        fromItemId: current.itemId,
        newItemId: change.newItemId,
      },
      preview: {
        date: change.date,
        slot: change.slot,
        slotName: meal.name,
        from: { itemId: current.itemId, name: current.name },
        to: {
          itemId: pick.itemId,
          name: pick.item.name,
          kcalDeltaPct: pick.kcalDeltaPct,
          proteinDeltaG: pick.proteinDeltaG,
        },
      },
    };
  }

  private async activeWorkoutItem(userId: string, planItemId: string) {
    const plan = await this.deps.workoutPlans.activePlan(userId);
    if (!plan) throw new ProposalRejected('There is no active workout plan.');
    for (const day of plan.days) {
      const item = day.items.find((it) => it.itemId === planItemId);
      if (item) return { plan, day, item };
    }
    throw new ProposalRejected('That exercise is not in the active workout plan.', {
      planItemIds: plan.days.flatMap((d) => d.items.map((it) => it.itemId)).slice(0, 40),
    });
  }

  private async checkExerciseSwap(
    userId: string,
    change: z.infer<typeof ExerciseSwapChange>,
    locale: Locale,
  ) {
    const { plan, day, item } = await this.activeWorkoutItem(userId, change.planItemId);
    const planId = plan._id.toHexString();
    const options = await this.deps.workoutPlans.alternatives(
      userId,
      planId,
      change.planItemId,
      locale,
    );
    const pick = options.alternatives.find((a) => a.id === change.newExerciseId);
    if (!pick) {
      throw new ProposalRejected(
        'That exercise is not a safe alternative for this slot. Choose one of these.',
        {
          alternatives: options.alternatives
            .slice(0, 8)
            .map((a) => ({ exerciseId: a.id, name: a.name })),
        },
      );
    }
    return {
      change: {
        kind: 'exercise_swap',
        planId,
        planItemId: change.planItemId,
        fromExerciseId: item.exerciseId.toHexString(),
        newExerciseId: change.newExerciseId,
      },
      preview: {
        dayIndex: day.dayIndex,
        dayTitle: localize(day.title, locale),
        from: { exerciseId: options.current.id, name: options.current.name },
        to: { exerciseId: pick.id, name: pick.name },
      },
    };
  }

  // ----- The user's decision ---------------------------------------------------------------------

  /** Pending proposals past their expiry become "expired". */
  private async expireDue(userId: string) {
    await this.deps.model.updateMany(
      { userId: new Types.ObjectId(userId), status: 'pending', expiresAt: { $lte: this.now() } },
      { $set: { status: 'expired', decidedAt: this.now() } },
    );
  }

  async list(userId: string, status?: ProposalStatus) {
    await this.expireDue(userId);
    const docs = await this.deps.model
      .find({
        userId: new Types.ObjectId(userId),
        ...(status
          ? { status: status === 'pending' ? { $in: ['pending', 'applying'] } : status }
          : {}),
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .lean<CoachProposalDoc[]>();
    return { items: docs.map(proposalView) };
  }

  private async load(userId: string, id: string): Promise<CoachProposalDoc> {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Proposal not found.');
    await this.expireDue(userId);
    const doc = await this.deps.model
      .findOne({ _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) })
      .lean<CoachProposalDoc>();
    if (!doc) throw errors.notFound('Proposal not found.');
    return doc;
  }

  private static assertPending(p: CoachProposalDoc) {
    if (p.status === 'expired') {
      throw new AppError(409, ErrorCode.PROPOSAL_EXPIRED, {
        detail: `Suggestions expire after ${String(PROPOSAL_TTL_DAYS)} days. Ask the coach again.`,
      });
    }
    if (p.status === 'applying') {
      throw new AppError(409, ErrorCode.CONFLICT, {
        detail: 'This suggestion is being applied.',
        headers: { 'Retry-After': '2' },
      });
    }
    if (DECIDED.includes(p.status)) {
      throw new AppError(409, ErrorCode.CONFLICT, {
        detail: `This suggestion was already ${p.status}.`,
      });
    }
  }

  /** Another request decided it first: the error that request's outcome calls for. */
  private async lostRace(userId: string, id: string): Promise<AppError> {
    try {
      CoachProposalService.assertPending(await this.load(userId, id));
    } catch (err) {
      if (err instanceof AppError) return err;
      throw err;
    }
    return errors.conflict('This suggestion changed; reload it.');
  }

  async reject(userId: string, id: string) {
    const p = await this.load(userId, id);
    CoachProposalService.assertPending(p);
    const updated = await this.deps.model
      .findOneAndUpdate(
        { _id: p._id, userId: p.userId, status: 'pending' },
        { $set: { status: 'rejected', decidedAt: this.now() } },
        { returnDocument: 'after' },
      )
      .lean<CoachProposalDoc>();
    if (!updated) throw await this.lostRace(userId, id);
    return { proposal: proposalView(updated) };
  }

  /** Applies the change through the app's own services, after validating it again. */
  async accept(userId: string, id: string, locale: Locale) {
    const p = await this.load(userId, id);
    CoachProposalService.assertPending(p);
    const claimed = await this.deps.model
      .findOneAndUpdate(
        { _id: p._id, userId: p.userId, status: 'pending', expiresAt: { $gt: this.now() } },
        { $set: { status: 'applying' } },
        { returnDocument: 'after' },
      )
      .lean<CoachProposalDoc>();
    if (!claimed) throw await this.lostRace(userId, id);

    let result: unknown;
    try {
      result = await this.apply(userId, claimed, locale);
    } catch (err) {
      if (
        err instanceof ProposalRejected ||
        (err instanceof AppError && STALE_STATUSES.has(err.status))
      ) {
        const detail =
          err instanceof AppError ? (err.detail ?? err.message) : (err as Error).message;
        await this.deps.model.updateOne(
          { _id: claimed._id },
          { $set: { status: 'stale', decidedAt: this.now(), staleReason: detail.slice(0, 300) } },
        );
        throw new AppError(409, ErrorCode.PROPOSAL_STALE, {
          detail: `${detail} Nothing was changed.`,
        });
      }
      await this.deps.model.updateOne({ _id: claimed._id }, { $set: { status: 'pending' } });
      throw err;
    }
    const accepted = await this.deps.model
      .findOneAndUpdate(
        { _id: claimed._id },
        { $set: { status: 'accepted', decidedAt: this.now() } },
        { returnDocument: 'after' },
      )
      .lean<CoachProposalDoc>();
    return { proposal: proposalView(accepted ?? claimed), result };
  }

  private async apply(userId: string, p: CoachProposalDoc, locale: Locale): Promise<unknown> {
    const change = p.change;
    switch (p.kind) {
      case 'targets': {
        const parsed = TargetsChange.parse(change);
        // Re-validate against today's profile and health answers.
        await this.previewTargets(userId, parsed, locale);
        const { sections } = await this.deps.profiles.context(userId);
        const updates: Record<string, unknown> = {};
        if (parsed.goal !== undefined || parsed.targetWeightKg !== undefined) {
          const goal: Record<string, unknown> = { ...(sections.goal ?? {}) };
          if (parsed.goal !== undefined) goal.goal = parsed.goal;
          if (parsed.targetWeightKg === null) delete goal.targetWeightKg;
          else if (parsed.targetWeightKg !== undefined) goal.targetWeightKg = parsed.targetWeightKg;
          updates.goal = goal;
        }
        if (parsed.activityLevel !== undefined) {
          updates.activity = { ...(sections.activity ?? {}), activityLevel: parsed.activityLevel };
        }
        // Saving the profile recomputes the targets (profile change hook).
        await this.deps.profiles.updateProfile(userId, updates);
        return { targets: await this.deps.targets.current(userId, locale) };
      }
      case 'meal_swap': {
        const c = change as {
          planId: string;
          date: string;
          slot: (typeof MEAL_SLOTS)[number];
          itemIndex: number;
          fromItemId: string;
          newItemId: string;
        };
        const plan = await this.deps.mealPlans.get(userId, c.planId, locale);
        const current = plan.days
          .find((d) => d.localDate === c.date)
          ?.meals.find((m) => m.slot === c.slot)?.items[c.itemIndex];
        if (plan.status !== 'active' || current?.itemId !== c.fromItemId) {
          throw new ProposalRejected('The meal plan changed since this was suggested.');
        }
        const at = { localDate: c.date, slot: c.slot, itemIndex: c.itemIndex };
        return {
          mealPlan: await this.deps.mealPlans.swap(
            userId,
            c.planId,
            at,
            c.newItemId,
            plan.etag,
            locale,
          ),
        };
      }
      case 'exercise_swap': {
        const c = change as {
          planId: string;
          planItemId: string;
          fromExerciseId: string;
          newExerciseId: string;
        };
        const { plan, item } = await this.activeWorkoutItem(userId, c.planItemId);
        if (
          plan._id.toHexString() !== c.planId ||
          item.exerciseId.toHexString() !== c.fromExerciseId
        ) {
          throw new ProposalRejected('The workout plan changed since this was suggested.');
        }
        return {
          workoutPlan: await this.deps.workoutPlans.swap(
            userId,
            c.planId,
            c.planItemId,
            c.newExerciseId,
            undefined,
            locale,
          ),
        };
      }
    }
  }

  async deleteForConversation(userId: string, conversationId: Types.ObjectId) {
    await this.deps.model.deleteMany({ userId: new Types.ObjectId(userId), conversationId });
  }

  async deleteForUser(userId: string) {
    await this.deps.model.deleteMany({ userId: new Types.ObjectId(userId) });
  }
}
