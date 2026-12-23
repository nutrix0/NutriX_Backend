import { Types, type ClientSession } from 'mongoose';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import { fieldErrorsFromZod } from '../../core/http/problem.js';
import type { ProfileDoc, ProfileModel } from './profile.model.js';
import {
  crossStepIssues,
  ONBOARDING_STEPS,
  ONBOARDING_VERSION,
  STEP_IDS,
  STEP_SCHEMAS,
  type ProfileSections,
  type StepId,
} from './onboarding.steps.js';
import { memo } from '../../core/http/request-cache.js';

export interface OnboardingState {
  version: number;
  completed: boolean;
  completedAt: Date | null;
  nextStep: StepId | null;
  steps: { id: StepId; required: boolean; completed: boolean; title: string; why: string }[];
  answers: ProfileSections;
}

export interface ProfileChange {
  /** Steps saved by this change (empty when onboarding was just completed). */
  steps: StepId[];
  /** True once onboarding is complete, including the call that completes it. */
  onboardingCompleted: boolean;
  completedNow: boolean;
}
type ChangeListener = (userId: string, change: ProfileChange) => Promise<void>;

export interface ProfileContext {
  sections: ProfileSections;
  onboardingCompleted: boolean;
}

function sectionsOf(doc: ProfileDoc): ProfileSections {
  const sections: Record<string, unknown> = {};
  for (const id of STEP_IDS) if (doc[id] !== undefined && doc[id] !== null) sections[id] = doc[id];
  return sections;
}

export class ProfileService {
  private readonly listeners: ChangeListener[] = [];

  constructor(private readonly model: ProfileModel) {}

  /** Called after any saved change (e.g. to recompute targets). */
  onChange(listener: ChangeListener): void {
    this.listeners.push(listener);
  }

  private async emit(userId: string, change: ProfileChange) {
    for (const listener of this.listeners) await listener(userId, change);
  }

  async context(userId: string): Promise<ProfileContext> {
    const doc = await this.load(userId);
    return { sections: sectionsOf(doc), onboardingCompleted: Boolean(doc.onboarding.completedAt) };
  }

  async createEmpty(userId: string, session?: ClientSession) {
    await this.model.create(
      [{ userId: new Types.ObjectId(userId), onboarding: { version: ONBOARDING_VERSION } }],
      session ? { session } : {},
    );
  }

  private async load(userId: string): Promise<ProfileDoc> {
    const doc = await memo(`profile:${userId}`, () =>
      this.model
        .findOne({ userId: new Types.ObjectId(userId) })
        .lean<ProfileDoc>()
        .exec(),
    );
    if (!doc) throw errors.notFound('Profile not found.');
    return doc;
  }

  /** Validates sections and cross-step rules against the merged result. Throws VALIDATION_FAILED. */
  validate(
    existing: ProfileSections,
    updates: Partial<Record<StepId, unknown>>,
    location: (step: StepId) => string = (step) => `body.${step}`,
  ): ProfileSections {
    const parsed: Record<string, unknown> = {};
    const fieldErrors = [];
    for (const [id, value] of Object.entries(updates)) {
      const schema = STEP_SCHEMAS[id as StepId];
      const result = schema.safeParse(value);
      if (result.success) parsed[id] = result.data;
      else fieldErrors.push(...fieldErrorsFromZod(result.error, location(id as StepId)));
    }
    if (fieldErrors.length) throw errors.validation(fieldErrors);
    const merged: ProfileSections = { ...existing, ...parsed };
    const cross = crossStepIssues(merged);
    if (cross.length) throw errors.validation(cross.map((c) => ({ ...c, path: `body.${c.path}` })));
    return parsed;
  }

  async onboardingState(userId: string, locale: Locale): Promise<OnboardingState> {
    return this.toState(await this.load(userId), locale);
  }

  async saveStep(
    userId: string,
    step: StepId,
    data: unknown,
    locale: Locale,
  ): Promise<OnboardingState> {
    const doc = await this.load(userId);
    const parsed = this.validate(sectionsOf(doc), { [step]: data }, () => 'body');
    const updated = await this.model
      .findOneAndUpdate(
        { _id: doc._id },
        { $set: { [step]: parsed[step] }, $addToSet: { 'onboarding.completedSteps': step } },
        { returnDocument: 'after' },
      )
      .lean<ProfileDoc>();
    if (!updated) throw errors.notFound('Profile not found.');
    await this.emit(userId, {
      steps: [step],
      onboardingCompleted: Boolean(updated.onboarding.completedAt),
      completedNow: false,
    });
    return this.toState(updated, locale);
  }

  async complete(userId: string, locale: Locale): Promise<OnboardingState> {
    const doc = await this.load(userId);
    const missing = ONBOARDING_STEPS.filter(
      (s) => s.required && !doc.onboarding.completedSteps.includes(s.id),
    ).map((s) => s.id);
    if (missing.length) {
      throw new AppError(409, ErrorCode.ONBOARDING_INCOMPLETE, {
        detail: `Complete these steps first: ${missing.join(', ')}.`,
        errors: missing.map((id) => ({ path: id, message: 'step not completed' })),
      });
    }
    if (doc.onboarding.completedAt) return this.toState(doc, locale);
    const updated = await this.model
      .findOneAndUpdate(
        { _id: doc._id },
        { $set: { 'onboarding.completedAt': new Date() } },
        { returnDocument: 'after' },
      )
      .lean<ProfileDoc>();
    if (!updated) throw errors.notFound('Profile not found.');
    await this.emit(userId, { steps: [], onboardingCompleted: true, completedNow: true });
    return this.toState(updated, locale);
  }

  async getProfile(userId: string) {
    const doc = await this.load(userId);
    return {
      ...sectionsOf(doc),
      onboarding: this.onboardingSummary(doc),
      updatedAt: doc.updatedAt,
    };
  }

  /** Updates whole sections (same validation as onboarding). Saved sections count as completed steps. */
  async updateProfile(userId: string, updates: Partial<Record<StepId, unknown>>) {
    const doc = await this.load(userId);
    const parsed = this.validate(sectionsOf(doc), updates);
    const ids = Object.keys(parsed);
    if (ids.length > 0) {
      await this.model.updateOne(
        { _id: doc._id },
        { $set: parsed, $addToSet: { 'onboarding.completedSteps': { $each: ids } } },
      );
      await this.emit(userId, {
        steps: ids as StepId[],
        onboardingCompleted: Boolean(doc.onboarding.completedAt),
        completedNow: false,
      });
    }
    return this.getProfile(userId);
  }

  async summary(userId: string) {
    const doc = await this.model.findOne({ userId: new Types.ObjectId(userId) }).lean<ProfileDoc>();
    return doc
      ? {
          displayName: (doc.basics as { displayName?: string } | undefined)?.displayName ?? null,
          onboarding: this.onboardingSummary(doc),
        }
      : {
          displayName: null,
          onboarding: { completed: false, completedSteps: [], nextStep: 'basics' as StepId },
        };
  }

  private onboardingSummary(doc: ProfileDoc) {
    const done = new Set(doc.onboarding.completedSteps);
    return {
      completed: doc.onboarding.completedAt !== null && doc.onboarding.completedAt !== undefined,
      completedSteps: ONBOARDING_STEPS.filter((s) => done.has(s.id)).map((s) => s.id),
      nextStep: ONBOARDING_STEPS.find((s) => !done.has(s.id))?.id ?? null,
    };
  }

  private toState(doc: ProfileDoc, locale: Locale): OnboardingState {
    const done = new Set(doc.onboarding.completedSteps);
    return {
      version: doc.onboarding.version,
      completed: Boolean(doc.onboarding.completedAt),
      completedAt: doc.onboarding.completedAt ?? null,
      nextStep: ONBOARDING_STEPS.find((s) => !done.has(s.id))?.id ?? null,
      steps: ONBOARDING_STEPS.map((s) => ({
        id: s.id,
        required: s.required,
        completed: done.has(s.id),
        title: localize(s.title, locale),
        why: localize(s.why, locale),
      })),
      answers: sectionsOf(doc),
    };
  }
}
