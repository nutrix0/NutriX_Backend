import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { DietProfile, NutritionTargets } from '../../engine/nutrition/types.js';
import type { HealthProfileService } from '../health/health-profile.service.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { TargetsService } from '../targets/targets.service.js';
import type { TrainingContextService } from '../workouts/training-context.js';
import type { Display } from './nutrition-library.js';

/** Everything the nutrition engine needs about a user, assembled from profile, screening and targets. */
export interface DietContext {
  timezone: string;
  profile: DietProfile;
  targets: NutritionTargets;
  /** When the targets in use were computed (a plan built before this is "stale"). */
  targetsComputedAt: Date;
  display: Display;
}

export class DietContextService {
  constructor(
    private readonly deps: {
      profiles: ProfileService;
      health: HealthProfileService;
      targets: TargetsService;
      training: TrainingContextService;
    },
  ) {}

  timezoneOf(userId: string): Promise<string> {
    return this.deps.training.timezoneOf(userId);
  }

  /** Throws 409 ONBOARDING_INCOMPLETE until the profile has what a meal plan needs. */
  async forUser(userId: string): Promise<DietContext> {
    const profile = await this.deps.profiles.context(userId);
    const diet = profile.sections.diet;
    const targets = profile.onboardingCompleted
      ? await this.deps.targets.refresh(userId, 'recalculation')
      : null;
    if (!diet || !targets) {
      throw new AppError(409, ErrorCode.ONBOARDING_INCOMPLETE, {
        detail: 'Finish onboarding to get a meal plan.',
      });
    }
    const safety = await this.deps.health.safetyContext(userId);
    const r = targets.result;
    const tags = safety.constraintTags;
    return {
      timezone: await this.timezoneOf(userId),
      profile: {
        dietType: diet.type,
        jain: diet.jainFriendly,
        allergies: diet.allergies,
        restrictions: diet.restrictions,
        cuisines: diet.cuisines,
        budget: diet.budget,
        mealsPerDay: diet.mealsPerDay as DietProfile['mealsPerDay'],
        dislikedItemIds: [],
        constraintTags: tags,
      },
      targets: {
        kcal: r.energy.calories,
        kcalRange: r.energy.calorieRange,
        proteinG: r.macros.proteinG,
        carbsG: r.macros.carbsG,
        fatG: r.macros.fatG,
        fibreG: r.macros.fibreG,
        waterMl: r.waterMl,
      },
      targetsComputedAt: targets.effectiveFrom,
      display: {
        showCalorieNumbers: r.display.showCalorieNumbers && !tags.includes('hide_calorie_numbers'),
        showWaterTarget: !tags.includes('fluid_guidance_from_doctor'),
      },
    };
  }

  /** Like forUser, but null instead of 409 (for optional fields such as `safeForUser`). */
  async maybeForUser(userId: string): Promise<DietContext | null> {
    try {
      return await this.forUser(userId);
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.ONBOARDING_INCOMPLETE) return null;
      throw err;
    }
  }
}
