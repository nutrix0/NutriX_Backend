import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import { ageOn } from '../../engine/age.js';
import {
  computeTargets,
  ENGINE_VERSION,
  type SafetyContext,
  type TargetInputs,
  type Targets,
} from '../../engine/targets.js';
import type { HealthProfileService } from '../health/health-profile.service.js';
import { crossStepIssues, type ProfileSections, type StepId } from '../profile/onboarding.steps.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { UserModel } from '../users/user.model.js';
import { NOTE_MESSAGES } from './targets.messages.js';
import type { TargetReason, TargetsDoc, TargetsModel } from './targets.model.js';
import { memo } from '../../core/http/request-cache.js';

/** Profile sections the engine reads. */
export const TARGET_INPUT_STEPS: readonly StepId[] = [
  'basics',
  'body',
  'goal',
  'activity',
  'workout',
];

export type TargetsResultView = Omit<Targets, 'notes'> & {
  notes: { code: Targets['notes'][number]; message: string }[];
};

export interface TargetsView extends TargetsResultView {
  id: string;
  effectiveFrom: Date;
  reason: TargetReason;
  inputs: TargetInputs;
}

export interface CurrentTargetsView extends TargetsView {
  safety: {
    riskLevel: SafetyContext['riskLevel'];
    requiresClearance: boolean;
    healthQuestionnaireAnswered: boolean;
  };
}

/** What-if overrides: only fields that change the calculation. `null` clears target weight. */
export interface PreviewOverrides {
  basics?: { sexForCalc?: TargetInputs['sex'] | undefined } | undefined;
  body?: { heightCm?: number; currentWeightKg?: number; waistCm?: number } | undefined;
  goal?: { goal?: TargetInputs['goal']; targetWeightKg?: number | null } | undefined;
  activity?:
    | { activityLevel?: TargetInputs['activityLevel']; experience?: TargetInputs['experience'] }
    | undefined;
  workout?: { daysPerWeek?: number; sessionMinutes?: number } | undefined;
}

const DELTA_FIELDS = [
  ['calories', (t: Targets) => t.energy.calories],
  ['proteinG', (t: Targets) => t.macros.proteinG],
  ['carbsG', (t: Targets) => t.macros.carbsG],
  ['fatG', (t: Targets) => t.macros.fatG],
  ['waterMl', (t: Targets) => t.waterMl],
  ['weeklyWeightChangeKg', (t: Targets) => t.energy.weeklyWeightChangeKg],
] as const;

export class TargetsService {
  constructor(
    private readonly deps: {
      model: TargetsModel;
      profiles: ProfileService;
      users: UserModel;
      health: HealthProfileService;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Builds engine inputs from profile sections; lists the steps that are still missing. */
  inputsFromSections(
    s: ProfileSections,
    dob: Date,
  ): { inputs: TargetInputs; missing: [] } | { inputs: null; missing: StepId[] } {
    const missing = TARGET_INPUT_STEPS.filter((id) => !s[id]);
    if (!s.basics || !s.body || !s.goal || !s.activity || !s.workout) {
      return { inputs: null, missing };
    }
    const inputs: TargetInputs = {
      sex: s.basics.sexForCalc,
      ageYears: ageOn(dob, this.now()),
      heightCm: s.body.heightCm,
      weightKg: s.body.currentWeightKg,
      targetWeightKg: s.goal.targetWeightKg,
      waistCm: s.body.waistCm,
      goal: s.goal.goal,
      activityLevel: s.activity.activityLevel,
      experience: s.activity.experience,
      sessionsPerWeek: s.workout.daysPerWeek,
      sessionMinutes: s.workout.sessionMinutes,
    };
    // Optional fields are left out rather than stored as null.
    if (inputs.targetWeightKg === undefined) delete inputs.targetWeightKg;
    if (inputs.waistCm === undefined) delete inputs.waistCm;
    return { inputs, missing: [] };
  }

  private async dobOf(userId: string): Promise<Date> {
    const user = await memo(`dob:${userId}`, () =>
      this.deps.users.findById(userId).select('dob').lean<{ dob: Date } | null>().exec(),
    );
    if (!user) throw errors.notFound('User not found.');
    return user.dob;
  }

  private static hash(inputs: TargetInputs, safety: SafetyContext): string {
    const canonical = JSON.stringify({
      engine: ENGINE_VERSION,
      inputs,
      safety: {
        riskLevel: safety.riskLevel,
        requiresClearance: safety.requiresClearance,
        constraintTags: [...safety.constraintTags].sort(),
      },
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  private latest(userId: string) {
    return this.deps.model
      .findOne({ userId: new Types.ObjectId(userId) })
      .sort({ effectiveFrom: -1, _id: -1 })
      .lean<TargetsDoc>();
  }

  /**
   * Recomputes targets from the current profile and health screening. Adds a history row
   * only when the inputs changed. Returns null until onboarding is complete.
   */
  refresh(userId: string, reason: TargetReason): Promise<TargetsDoc | null> {
    // Reads refresh with 'recalculation'; within one GET the inputs can't change, so once is enough.
    return reason === 'recalculation'
      ? memo(`targets:${userId}`, () => this.recompute(userId, reason))
      : this.recompute(userId, reason);
  }

  private async recompute(userId: string, reason: TargetReason): Promise<TargetsDoc | null> {
    const profile = await this.deps.profiles.context(userId);
    if (!profile.onboardingCompleted) return null;
    const { inputs } = this.inputsFromSections(profile.sections, await this.dobOf(userId));
    if (!inputs) return null;
    const safety = await this.deps.health.safetyContext(userId);
    const inputsHash = TargetsService.hash(inputs, safety);

    const latest = await this.latest(userId);
    if (latest?.inputsHash === inputsHash) return latest;

    const created = await this.deps.model.create({
      userId: new Types.ObjectId(userId),
      effectiveFrom: this.now(),
      reason,
      engineVersion: ENGINE_VERSION,
      inputsHash,
      inputs,
      result: computeTargets(inputs, safety),
      healthInfluenced: safety.riskLevel !== 'unassessed',
    });
    return created.toObject();
  }

  async current(userId: string, locale: Locale): Promise<CurrentTargetsView> {
    // Refreshing on read keeps targets right after birthdays, engine upgrades or missed hooks.
    const doc = await this.refresh(userId, 'recalculation');
    if (!doc) {
      throw new AppError(409, ErrorCode.ONBOARDING_INCOMPLETE, {
        detail: 'Finish onboarding to get your targets.',
      });
    }
    const safety = await this.deps.health.safetyContext(userId);
    return {
      ...this.view(doc, locale),
      safety: {
        riskLevel: safety.riskLevel,
        requiresClearance: safety.requiresClearance,
        healthQuestionnaireAnswered: safety.riskLevel !== 'unassessed',
      },
    };
  }

  async history(
    userId: string,
    opts: { limit: number; cursor?: string | undefined },
    locale: Locale,
  ): Promise<{ items: TargetsView[]; nextCursor: string | null }> {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (opts.cursor) {
      const { at, id } = decodeCursor(opts.cursor);
      filter.$or = [{ effectiveFrom: { $lt: at } }, { effectiveFrom: at, _id: { $lt: id } }];
    }
    const docs = await this.deps.model
      .find(filter)
      .sort({ effectiveFrom: -1, _id: -1 })
      .limit(opts.limit + 1)
      .lean<TargetsDoc[]>();
    const page = docs.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      items: page.map((d) => this.view(d, locale)),
      nextCursor: docs.length > opts.limit && last ? encodeCursor(last) : null,
    };
  }

  /** What-if calculation on top of the saved profile. Nothing is saved. */
  async preview(userId: string, overrides: PreviewOverrides, locale: Locale) {
    const profile = await this.deps.profiles.context(userId);
    const merged: Record<string, unknown> = { ...profile.sections };
    for (const id of TARGET_INPUT_STEPS) {
      const patch = overrides[id as keyof PreviewOverrides];
      if (patch) merged[id] = { ...(profile.sections[id] ?? {}), ...patch };
    }
    const goal = merged.goal as { targetWeightKg?: number | null } | undefined;
    if (goal?.targetWeightKg === null) delete goal.targetWeightKg;

    const sections = merged as ProfileSections;
    const issues = crossStepIssues(sections);
    if (issues.length) {
      throw errors.validation(issues.map((i) => ({ ...i, path: `body.${i.path}` })));
    }
    const built = this.inputsFromSections(sections, await this.dobOf(userId));
    if (!built.inputs) {
      throw new AppError(409, ErrorCode.ONBOARDING_INCOMPLETE, {
        detail: `A preview needs these profile steps: ${built.missing.join(', ')}.`,
        errors: built.missing.map((id) => ({ path: id, message: 'step not completed' })),
      });
    }
    const preview = computeTargets(built.inputs, await this.deps.health.safetyContext(userId));
    const current = profile.onboardingCompleted ? await this.latest(userId) : null;
    return {
      inputs: built.inputs,
      targets: this.resultView(preview, locale),
      current: current ? this.view(current, locale) : null,
      changes: current
        ? Object.fromEntries(
            DELTA_FIELDS.map(([key, get]) => [
              key,
              Math.round((get(preview) - get(current.result)) * 100) / 100,
            ]),
          )
        : null,
    };
  }

  /** Health consent withdrawn: delete targets computed with health data, then recompute. */
  async purgeHealthInfluenced(userId: string): Promise<void> {
    await this.deps.model.deleteMany({
      userId: new Types.ObjectId(userId),
      healthInfluenced: true,
    });
    await this.refresh(userId, 'health_update');
  }

  private resultView(t: Targets, locale: Locale): TargetsResultView {
    return {
      ...t,
      notes: t.notes.map((code) => ({ code, message: localize(NOTE_MESSAGES[code], locale) })),
    };
  }

  private view(doc: TargetsDoc, locale: Locale): TargetsView {
    return {
      id: doc._id.toHexString(),
      effectiveFrom: doc.effectiveFrom,
      reason: doc.reason,
      inputs: doc.inputs,
      ...this.resultView(doc.result, locale),
    };
  }
}

function encodeCursor(doc: TargetsDoc): string {
  return Buffer.from(`${doc.effectiveFrom.getTime()}.${doc._id.toHexString()}`).toString(
    'base64url',
  );
}

function decodeCursor(cursor: string): { at: Date; id: Types.ObjectId } {
  const [ms, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
  const at = new Date(Number(ms));
  if (!id || !Types.ObjectId.isValid(id) || Number.isNaN(at.getTime())) {
    throw errors.validation([{ path: 'query.cursor', message: 'invalid cursor' }]);
  }
  return { at, id: new Types.ObjectId(id) };
}
