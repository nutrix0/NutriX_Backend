import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { BuilderInput } from '../../engine/workout/builder.js';
import type { ExerciseFilterContext } from '../../engine/workout/exercise.js';
import type { ValidationContext } from '../../engine/workout/validator.js';
import type { HealthProfileService } from '../health/health-profile.service.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { TargetsService } from '../targets/targets.service.js';
import type { UserModel } from '../users/user.model.js';
import { memo } from '../../core/http/request-cache.js';

/** Everything the workout engine needs to know about a user, assembled from their profile. */
export interface TrainingContext {
  timezone: string;
  builder: BuilderInput;
  filter: ExerciseFilterContext;
  validation: ValidationContext;
}

export class TrainingContextService {
  constructor(
    private readonly deps: {
      profiles: ProfileService;
      health: HealthProfileService;
      targets: TargetsService;
      users: UserModel;
    },
  ) {}

  async timezoneOf(userId: string): Promise<string> {
    const user = await memo(`tz:${userId}`, () =>
      this.deps.users
        .findById(userId)
        .select('timezone')
        .lean<{ timezone?: string } | null>()
        .exec(),
    );
    if (!user) throw errors.notFound('User not found.');
    return user.timezone ?? 'Asia/Kolkata';
  }

  /** Throws 409 ONBOARDING_INCOMPLETE until the profile has what a plan needs. */
  async forUser(userId: string): Promise<TrainingContext> {
    const profile = await this.deps.profiles.context(userId);
    const { goal, activity, workout } = profile.sections;
    const targets = profile.onboardingCompleted
      ? await this.deps.targets.refresh(userId, 'recalculation')
      : null;
    if (!goal || !activity || !workout || !targets) {
      throw new AppError(409, ErrorCode.ONBOARDING_INCOMPLETE, {
        detail: 'Finish onboarding to get a workout plan.',
      });
    }
    const safety = await this.deps.health.safetyContext(userId);
    const training = targets.result.training;
    const builder: BuilderInput = {
      goal: goal.goal,
      experience: activity.experience,
      location: workout.location,
      equipment: workout.equipment,
      daysPerWeek: workout.daysPerWeek,
      sessionMinutes: workout.sessionMinutes,
      preferredDays: workout.preferredDays,
      constraintTags: safety.constraintTags,
      intensityCap: training.intensityCap,
      hardSetsPerMuscle: training.hardSetsPerMuscle,
    };
    const filter: ExerciseFilterContext = {
      location: builder.location,
      equipment: builder.equipment,
      experience: builder.experience,
      constraintTags: builder.constraintTags,
      intensityCap: builder.intensityCap,
    };
    return {
      timezone: await this.timezoneOf(userId),
      builder,
      filter,
      validation: {
        ...filter,
        sessionMinutes: builder.sessionMinutes,
        daysPerWeek: builder.daysPerWeek,
        hardSetsPerMuscle: builder.hardSetsPerMuscle,
      },
    };
  }

  /** Like forUser, but null instead of 409 (for optional fields such as `safeForUser`). */
  async maybeForUser(userId: string): Promise<TrainingContext | null> {
    try {
      return await this.forUser(userId);
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.ONBOARDING_INCOMPLETE) return null;
      throw err;
    }
  }
}
