import { Types } from 'mongoose';
import type { z } from 'zod';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import {
  addDays,
  buildMealPlan,
  buildPlan,
  checkMealDraft,
  checkWorkoutDraft,
  chooseSplit,
  focusPatterns,
  isEligible,
  itemIssues,
  MEAL_VALIDATOR_VERSION,
  pickAdherence,
  planRoles,
  SLOTS_FOR_MEALS,
  slotTargets,
  validateMealPlan,
  validatePlan,
  weekdayOf,
  type BuildFocus,
  type BuildResult,
  type DietProfile,
  type ExerciseInfo,
  type LibraryItem,
  type MealPlanResult,
} from '../../engine/index.js';
import type { ConsentService } from '../../modules/consents/consent.service.js';
import type { DietContext, DietContextService } from '../../modules/nutrition/diet-context.js';
import {
  BLOCKING_ERRORS,
  type MealPlanService,
} from '../../modules/nutrition/meal-plan.service.js';
import type { ExerciseLibrary } from '../../modules/workouts/exercise-library.js';
import type {
  TrainingContext,
  TrainingContextService,
} from '../../modules/workouts/training-context.js';
import type { WorkoutPlanService } from '../../modules/workouts/workout-plan.service.js';
import type { AiService } from '../ai.service.js';
import {
  MEAL_PLAN_PROMPT_VERSION,
  MEAL_PLAN_SYSTEM,
  MealPlanDraftSchema,
  mealPlanCatalogue,
  mealPlanIssuesText,
  mealPlanRequest,
  type MealPlanPromptInput,
} from '../prompts/meal-plan.v1.js';
import {
  WORKOUT_PLAN_PROMPT_VERSION,
  WORKOUT_PLAN_SYSTEM,
  WorkoutPlanDraftSchema,
  workoutPlanCatalogue,
  workoutPlanIssuesText,
  workoutPlanRequest,
} from '../prompts/workout-plan.v1.js';
import type { AiQuotaService } from '../quota.js';
import { AiCallError, type AiEffort, type AiFeature, type AiMessage } from '../types.js';
import type { AiJobDoc, AiJobKind, AiJobModel, AiJobStage } from './ai-job.model.js';
import type { AiJobQueue } from './job-queue.js';
import type { FallbackReason, PlanGeneration } from './provenance.js';

/** Largest catalogue sent to the model (keeps the prompt well under 20K tokens). */
export const MAX_MEAL_CATALOGUE = 240;
export const MAX_EXERCISE_CATALOGUE = 160;

/** Output budgets include adaptive thinking, which counts toward max_tokens. */
const MAX_TOKENS: Record<AiJobKind, number> = { meal_plan: 16_000, workout_plan: 8_000 };
const EFFORT: AiEffort = 'medium';

const FEATURE: Record<AiJobKind, AiFeature> = {
  meal_plan: 'meal_plan',
  workout_plan: 'workout_plan',
};

type Attempt = 'initial' | 'repair' | 'escalation';
const NEXT: Record<Attempt, Attempt | null> = {
  initial: 'repair',
  repair: 'escalation',
  escalation: null,
};
const STAGE: Record<Attempt, { stage: AiJobStage; progress: number }> = {
  initial: { stage: 'generating', progress: 30 },
  repair: { stage: 'repairing', progress: 55 },
  escalation: { stage: 'escalating', progress: 75 },
};

const INVALID_OUTPUT_NOTE =
  'Your previous answer was cut off or did not match the JSON schema. Answer again with the complete JSON only, and keep it short.';

interface JobOutcome {
  planId: Types.ObjectId;
  mode: 'ai' | 'template';
  model?: string;
  promptVersion?: string;
  fallbackReason?: FallbackReason;
  attempts: number;
}

type PipelineResult<P> =
  | { ok: true; plan: P; attempts: number; model: string }
  | { ok: false; fallback: FallbackReason; attempts: number };

/** Catalogue codes are short so the model copies them reliably and the prompt stays small. */
export function mealCatalogue(
  items: readonly LibraryItem[],
  profile: DietProfile,
): Map<string, LibraryItem> {
  const usable = items
    .filter((item) => {
      if (planRoles(item).length === 0) return false;
      const issues = itemIssues(item, profile);
      return issues.safety.length === 0 && issues.preference.length === 0;
    })
    .sort((a, b) => (a.kind !== b.kind ? (a.kind === 'recipe' ? -1 : 1) : a.slug < b.slug ? -1 : 1))
    .slice(0, MAX_MEAL_CATALOGUE);
  const out = new Map<string, LibraryItem>();
  let r = 0;
  let f = 0;
  for (const item of usable) {
    out.set(item.kind === 'recipe' ? `r${String(++r)}` : `f${String(++f)}`, item);
  }
  return out;
}

export function exerciseCatalogue(
  library: readonly ExerciseInfo[],
  ctx: TrainingContext,
  focuses: readonly BuildFocus[],
): Map<string, ExerciseInfo> {
  const patterns = new Set(focuses.flatMap((f) => focusPatterns(f)));
  const usable = library
    .filter((ex) => patterns.has(ex.movementPattern) && isEligible(ex, ctx.filter))
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .slice(0, MAX_EXERCISE_CATALOGUE);
  return new Map(usable.map((ex, i) => [`e${String(i + 1)}`, ex]));
}

/**
 * AI plan generation jobs: request (consent, quota, routing), the worker-side pipeline
 * (model picks → deterministic plan → validators → repair → escalation → template fallback),
 * and status. The model only ever chooses ids from server-filtered catalogues.
 */
export class PlanGenerationService {
  constructor(
    private readonly deps: {
      jobs: AiJobModel;
      ai: AiService;
      quota: AiQuotaService;
      consents: ConsentService;
      mealPlans: MealPlanService;
      workoutPlans: WorkoutPlanService;
      diet: DietContextService;
      training: TrainingContextService;
      exercises: ExerciseLibrary;
      queue: AiJobQueue;
      models: { default: string; escalation: string };
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Creates a job. Runs it inline when no model call is possible (the template is immediate). */
  async request(userId: string, kind: AiJobKind) {
    if (!(await this.deps.consents.isGranted(userId, 'ai_processing'))) {
      throw new AppError(403, ErrorCode.CONSENT_REQUIRED, {
        detail: 'Allow "AI processing" in your privacy settings to generate plans with AI.',
      });
    }
    let forced: FallbackReason | undefined;
    // Fail fast (409 ONBOARDING_INCOMPLETE etc.) before taking quota.
    if (kind === 'meal_plan') {
      await this.deps.diet.forUser(userId);
    } else {
      const ctx = await this.deps.training.forUser(userId);
      if (ctx.builder.constraintTags.includes('no_ai_training_plan')) forced = 'screening_no_ai';
    }
    if (!forced) {
      const reason = await this.deps.ai.unavailableReason();
      if (reason) forced = reason === 'not_configured' ? 'ai_unavailable' : 'budget_exhausted';
    }
    if (!forced) await this.deps.quota.consume(userId, FEATURE[kind]);

    const now = this.now();
    const job = await this.deps.jobs.create({
      userId: new Types.ObjectId(userId),
      kind,
      status: 'queued',
      stage: 'queued',
      progress: 0,
      ...(forced ? { forcedFallback: forced } : {}),
      quotaConsumed: !forced,
      createdAt: now,
      updatedAt: now,
    });
    const id = job._id.toHexString();
    if (forced) {
      await this.run(id);
    } else {
      try {
        await this.deps.queue.enqueue(id);
      } catch (err) {
        this.deps.logger.error({ err, jobId: id }, 'ai job not queued');
        await this.deps.quota.refund(userId, FEATURE[kind]);
        await this.fail(
          job._id,
          'SERVICE_UNAVAILABLE',
          'Plan generation is unavailable right now.',
        );
        throw errors.unavailable('Plan generation is unavailable right now; try again shortly.');
      }
    }
    return this.get(userId, id);
  }

  private async progress(id: Types.ObjectId, stage: AiJobStage, progress: number) {
    await this.deps.jobs.updateOne(
      { _id: id },
      { $set: { stage, progress, updatedAt: this.now() } },
    );
  }

  private async fail(id: Types.ObjectId, code: string, message: string) {
    const now = this.now();
    await this.deps.jobs.updateOne(
      { _id: id },
      {
        $set: {
          status: 'failed',
          stage: 'done',
          progress: 100,
          error: { code, message },
          finishedAt: now,
          updatedAt: now,
        },
      },
    );
  }

  /** Worker entry point. Safe to call twice: finished jobs are left alone. */
  async run(jobId: string): Promise<void> {
    if (!Types.ObjectId.isValid(jobId)) return;
    const now = this.now();
    const job = await this.deps.jobs
      .findOneAndUpdate(
        { _id: new Types.ObjectId(jobId), status: { $in: ['queued', 'running'] } },
        {
          $set: {
            status: 'running',
            stage: 'preparing',
            progress: 10,
            startedAt: now,
            updatedAt: now,
          },
        },
        { returnDocument: 'after' },
      )
      .lean<AiJobDoc>();
    if (!job) return;
    const userId = job.userId.toHexString();
    try {
      const outcome =
        job.kind === 'meal_plan' ? await this.runMeal(job) : await this.runWorkout(job);
      if (job.quotaConsumed && outcome.attempts === 0) {
        await this.deps.quota.refund(userId, FEATURE[job.kind]);
      }
      const done = this.now();
      await this.deps.jobs.updateOne(
        { _id: job._id },
        {
          $set: {
            status: 'succeeded',
            stage: 'done',
            progress: 100,
            result: outcome,
            finishedAt: done,
            updatedAt: done,
          },
        },
      );
    } catch (err) {
      this.deps.logger.error({ err, jobId, kind: job.kind }, 'ai generation job failed');
      if (job.quotaConsumed) {
        await this.deps.quota.refund(userId, FEATURE[job.kind]).catch((refundErr: unknown) => {
          this.deps.logger.error({ err: refundErr, jobId }, 'ai quota refund failed');
        });
      }
      const app = err instanceof AppError ? err : null;
      await this.fail(
        job._id,
        app?.code ?? 'INTERNAL',
        app?.detail ?? 'The plan could not be generated. Please try again.',
      );
    }
  }

  /** repair → escalation → template; never retries provider outages (the template is instant). */
  private async pipeline<D, P>(opts: {
    job: AiJobDoc;
    promptVersion: string;
    system: string;
    schema: z.ZodType<D>;
    first: AiMessage;
    evaluate: (draft: D) => { ok: boolean; plan: P; issuesText: string };
  }): Promise<PipelineResult<P>> {
    const { job } = opts;
    const userId = job.userId.toHexString();
    let attempt: Attempt | null = 'initial';
    let attempts = 0;
    let lastDraft: string | null = null;
    let lastIssues: string | null = null;

    while (attempt) {
      const current: Attempt = attempt;
      let messages: AiMessage[];
      if (current === 'initial') {
        messages = [opts.first];
      } else if (current === 'repair') {
        messages = lastDraft
          ? [
              opts.first,
              { role: 'assistant', content: [{ text: lastDraft }] },
              { role: 'user', content: [{ text: lastIssues ?? INVALID_OUTPUT_NOTE }] },
            ]
          : [
              {
                role: 'user',
                content: [...opts.first.content, { text: lastIssues ?? INVALID_OUTPUT_NOTE }],
              },
            ];
      } else {
        // A fresh conversation on the stronger model, told what went wrong before.
        messages = [
          {
            role: 'user',
            content: [
              ...opts.first.content,
              ...(lastIssues
                ? [{ text: `An earlier answer had these problems; avoid them.\n${lastIssues}` }]
                : []),
            ],
          },
        ];
      }
      await this.progress(job._id, STAGE[current].stage, STAGE[current].progress);
      attempts++;
      try {
        const res = await this.deps.ai.generate(
          {
            feature: FEATURE[job.kind],
            model:
              current === 'escalation' ? this.deps.models.escalation : this.deps.models.default,
            system: opts.system,
            messages,
            schema: opts.schema,
            maxTokens: MAX_TOKENS[job.kind],
            effort: EFFORT,
            userId,
            serverFallback: current === 'escalation',
          },
          { promptVersion: opts.promptVersion, jobId: job._id.toHexString(), attempt: current },
        );
        const verdict = opts.evaluate(res.data);
        if (verdict.ok) return { ok: true, plan: verdict.plan, attempts, model: res.model };
        lastDraft = JSON.stringify(res.data);
        lastIssues = verdict.issuesText;
        attempt = NEXT[current];
      } catch (err) {
        if (!(err instanceof AiCallError)) throw err;
        switch (err.reason) {
          case 'not_configured':
            return { ok: false, fallback: 'ai_unavailable', attempts: attempts - 1 };
          case 'budget_exhausted':
            return { ok: false, fallback: 'budget_exhausted', attempts: attempts - 1 };
          case 'timeout':
          case 'rate_limited':
          case 'provider_error':
            return { ok: false, fallback: 'provider_error', attempts };
          case 'refused':
            // No repair round for a decline: go straight to the escalation model (which has
            // server-side fallback), or give up if that was it.
            if (current === 'escalation') return { ok: false, fallback: 'refused', attempts };
            attempt = 'escalation';
            break;
          case 'max_tokens':
          case 'invalid_output':
            lastDraft = null;
            lastIssues = INVALID_OUTPUT_NOTE;
            attempt = NEXT[current];
            break;
        }
      }
    }
    return { ok: false, fallback: 'validation_failed', attempts };
  }

  // ----- Meal plans ------------------------------------------------------------------------

  private async mealTemplate(
    job: AiJobDoc,
    ctx: DietContext,
    reason: FallbackReason,
    attempts: number,
  ): Promise<JobOutcome> {
    const generation: PlanGeneration = {
      mode: 'template',
      validatorVersion: MEAL_VALIDATOR_VERSION,
      fallbackReason: reason,
      attempts,
      jobId: job._id,
      ...(attempts ? { promptVersion: MEAL_PLAN_PROMPT_VERSION } : {}),
    };
    await this.progress(job._id, 'saving', 90);
    const doc = await this.deps.mealPlans.saveTemplate(job.userId.toHexString(), ctx, generation);
    return {
      planId: doc._id,
      mode: 'template',
      fallbackReason: reason,
      attempts,
      ...(attempts ? { promptVersion: MEAL_PLAN_PROMPT_VERSION } : {}),
    };
  }

  private async runMeal(job: AiJobDoc): Promise<JobOutcome> {
    const userId = job.userId.toHexString();
    const ctx = await this.deps.diet.forUser(userId);
    if (job.forcedFallback) return this.mealTemplate(job, ctx, job.forcedFallback, 0);

    const inputs = await this.deps.mealPlans.planningInputs(userId, ctx);
    const slots = SLOTS_FOR_MEALS[ctx.profile.mealsPerDay];
    const dates = Array.from({ length: 7 }, (_, i) => addDays(inputs.weekStart, i));
    const catalogue = mealCatalogue(inputs.items, ctx.profile);
    const promptInput: MealPlanPromptInput = {
      slots,
      slotKcal: slotTargets(ctx.targets.kcal, slots),
      targets: { kcal: ctx.targets.kcal, proteinG: ctx.targets.proteinG },
      cuisines: ctx.profile.cuisines,
      budget: ctx.profile.budget,
      dietType: ctx.profile.jain ? `${ctx.profile.dietType} (Jain)` : ctx.profile.dietType,
      trainingDays: dates
        .map((d, i) => (inputs.trainingWeekdays.includes(weekdayOf(d)) ? i + 1 : 0))
        .filter((d) => d > 0),
      catalogue,
    };
    const seed = `${userId}:${inputs.weekStart}:ai:${job._id.toHexString()}`;

    const out = await this.pipeline({
      job,
      promptVersion: MEAL_PLAN_PROMPT_VERSION,
      system: MEAL_PLAN_SYSTEM,
      schema: MealPlanDraftSchema,
      first: {
        role: 'user',
        content: [
          { text: mealPlanCatalogue(promptInput), cache: true },
          { text: mealPlanRequest(promptInput) },
        ],
      },
      evaluate: (draft) => {
        const check = checkMealDraft(draft, { catalogue, dates, slots });
        const result: MealPlanResult = buildMealPlan({
          profile: ctx.profile,
          targets: ctx.targets,
          library: inputs.items,
          weekStart: inputs.weekStart,
          seed,
          trainingWeekdays: inputs.trainingWeekdays,
          picks: check.picks,
        });
        const blocking = validateMealPlan(
          result,
          ctx.profile,
          ctx.targets,
          inputs.library,
        ).errors.filter((e) => BLOCKING_ERRORS.has(e.code));
        return {
          ok: check.issues.length === 0 && blocking.length === 0 && check.pickCount > 0,
          plan: { result, adherence: pickAdherence(check.picks, result) },
          issuesText: mealPlanIssuesText(
            check.issues,
            blocking.map((e) => `The assembled plan failed a safety check (${e.code}).`),
          ),
        };
      },
    });
    if (!out.ok) return this.mealTemplate(job, ctx, out.fallback, out.attempts);

    await this.progress(job._id, 'saving', 90);
    const doc = await this.deps.mealPlans.saveGenerated(userId, ctx, out.plan.result, {
      mode: 'ai',
      model: out.model,
      promptVersion: MEAL_PLAN_PROMPT_VERSION,
      validatorVersion: MEAL_VALIDATOR_VERSION,
      attempts: out.attempts,
      pickAdherence: out.plan.adherence,
      jobId: job._id,
    });
    return {
      planId: doc._id,
      mode: 'ai',
      model: out.model,
      promptVersion: MEAL_PLAN_PROMPT_VERSION,
      attempts: out.attempts,
    };
  }

  // ----- Workout plans ---------------------------------------------------------------------

  private async workoutTemplate(
    job: AiJobDoc,
    ctx: TrainingContext,
    library: readonly ExerciseInfo[],
    reason: FallbackReason,
    attempts: number,
  ): Promise<JobOutcome> {
    const built = buildPlan(ctx.builder, library);
    if (!validatePlan(built.plan, new Map(library.map((e) => [e.id, e])), ctx.validation).valid) {
      throw errors.unavailable('The exercise library is not ready; try again later.');
    }
    await this.progress(job._id, 'saving', 90);
    const doc = await this.deps.workoutPlans.saveGenerated(job.userId.toHexString(), ctx, built, {
      mode: 'template',
      fallbackReason: reason,
      attempts,
      jobId: job._id,
      ...(attempts ? { promptVersion: WORKOUT_PLAN_PROMPT_VERSION } : {}),
    });
    return {
      planId: doc._id,
      mode: 'template',
      fallbackReason: reason,
      attempts,
      ...(attempts ? { promptVersion: WORKOUT_PLAN_PROMPT_VERSION } : {}),
    };
  }

  private async runWorkout(job: AiJobDoc): Promise<JobOutcome> {
    const userId = job.userId.toHexString();
    const ctx = await this.deps.training.forUser(userId);
    const library = await this.deps.exercises.infos();
    // Screening can change between request and run; check again.
    const forced =
      job.forcedFallback ??
      (ctx.builder.constraintTags.includes('no_ai_training_plan') ? 'screening_no_ai' : undefined);
    if (forced) return this.workoutTemplate(job, ctx, library, forced, 0);

    const byId = new Map(library.map((e) => [e.id, e]));
    const focuses = [...new Set(chooseSplit(ctx.builder).focuses)].filter(
      (f): f is BuildFocus => f !== 'custom',
    );
    const catalogue = exerciseCatalogue(library, ctx, focuses);
    const promptInput = { builder: ctx.builder, focuses, catalogue };

    const out = await this.pipeline({
      job,
      promptVersion: WORKOUT_PLAN_PROMPT_VERSION,
      system: WORKOUT_PLAN_SYSTEM,
      schema: WorkoutPlanDraftSchema,
      first: {
        role: 'user',
        content: [
          { text: workoutPlanCatalogue(promptInput), cache: true },
          { text: workoutPlanRequest(promptInput) },
        ],
      },
      evaluate: (draft) => {
        const check = checkWorkoutDraft(draft, { catalogue, focuses });
        const built: BuildResult = buildPlan(ctx.builder, library, check.preferred);
        const validation = validatePlan(built.plan, byId, ctx.validation);
        const picked = new Set(Object.values(check.preferred).flat());
        const items = built.plan.days.flatMap((d) => d.items);
        const adherence = items.length
          ? Math.round(
              (items.filter((i) => picked.has(i.exerciseId)).length / items.length) * 100,
            ) / 100
          : 0;
        return {
          ok: check.issues.length === 0 && validation.valid,
          plan: { built, adherence },
          issuesText: workoutPlanIssuesText(
            check.issues,
            validation.errors.map((e) => `The assembled plan failed a check (${e.code}).`),
          ),
        };
      },
    });
    if (!out.ok) return this.workoutTemplate(job, ctx, library, out.fallback, out.attempts);

    await this.progress(job._id, 'saving', 90);
    const doc = await this.deps.workoutPlans.saveGenerated(userId, ctx, out.plan.built, {
      mode: 'ai',
      model: out.model,
      promptVersion: WORKOUT_PLAN_PROMPT_VERSION,
      attempts: out.attempts,
      pickAdherence: out.plan.adherence,
      jobId: job._id,
    });
    return {
      planId: doc._id,
      mode: 'ai',
      model: out.model,
      promptVersion: WORKOUT_PLAN_PROMPT_VERSION,
      attempts: out.attempts,
    };
  }

  // ----- Status ------------------------------------------------------------------------------

  async get(userId: string, jobId: string) {
    if (!Types.ObjectId.isValid(jobId)) throw errors.notFound('Job not found.');
    const job = await this.deps.jobs
      .findOne({ _id: new Types.ObjectId(jobId), userId: new Types.ObjectId(userId) })
      .lean<AiJobDoc>();
    if (!job) throw errors.notFound('Job not found.');
    return jobView(job);
  }

  async status(userId: string) {
    const reason = await this.deps.ai.unavailableReason();
    const { tier, quotas } = await this.deps.quota.status(userId);
    return { enabled: reason === null, reason, tier, quotas };
  }
}

export function jobView(job: AiJobDoc) {
  return {
    id: job._id.toHexString(),
    kind: job.kind,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    result: job.result
      ? {
          planId: job.result.planId.toHexString(),
          mode: job.result.mode,
          model: job.result.model ?? null,
          promptVersion: job.result.promptVersion ?? null,
          fallbackReason: job.result.fallbackReason ?? null,
          attempts: job.result.attempts,
        }
      : null,
    error: job.error ? { code: job.error.code, message: job.error.message } : null,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
  };
}
export type AiJobView = ReturnType<typeof jobView>;
