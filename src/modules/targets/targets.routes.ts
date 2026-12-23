import { Router } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { resolveLocale } from '../../core/http/locale.js';
import { validateRequest } from '../../core/http/validate.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { NOTE_CODES } from '../../engine/targets.js';
import {
  ACTIVITY_LEVELS,
  EXPERIENCE_LEVELS,
  GOALS,
  RISK_LEVELS,
  SEXES,
} from '../../engine/vocab.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { BodyStep, GoalStep, SESSION_MINUTES } from '../profile/onboarding.steps.js';
import { TARGET_REASONS } from './targets.model.js';
import type { TargetsService } from './targets.service.js';

const Range = z.object({ min: z.number(), max: z.number() });

const TargetInputsSchema = z
  .object({
    sex: z.enum(SEXES),
    ageYears: z.number().int(),
    heightCm: z.number(),
    weightKg: z.number(),
    targetWeightKg: z.number().optional(),
    waistCm: z.number().optional(),
    goal: z.enum(GOALS),
    activityLevel: z.enum(ACTIVITY_LEVELS),
    experience: z.enum(EXPERIENCE_LEVELS),
    sessionsPerWeek: z.number().int(),
    sessionMinutes: z.number().int(),
  })
  .meta({ id: 'TargetInputs' });

const TargetsResultSchema = z
  .object({
    engineVersion: z.string(),
    energy: z.object({
      bmr: z.number().describe('Mifflin-St Jeor resting energy, kcal/day'),
      tdee: z.number().describe('Estimated maintenance, kcal/day'),
      maintenanceRange: Range.describe('Typical error band of the maintenance estimate'),
      calories: z.number().describe('Daily calorie target'),
      calorieRange: Range.describe('Acceptable day-to-day intake; never below the floor'),
      floor: z.number().describe('Safe minimum for this user'),
      adjustment: z.number().describe('calories − tdee; negative is a deficit'),
      weeklyWeightChangeKg: z.number(),
    }),
    macros: z.object({
      proteinG: z.number(),
      proteinGPerKg: z.number(),
      carbsG: z.number(),
      fatG: z.number(),
      fibreG: z.number(),
      split: z.object({ proteinPct: z.number(), carbsPct: z.number(), fatPct: z.number() }),
    }),
    waterMl: z.number(),
    training: z.object({
      sessionsPerWeek: z.number(),
      sessionMinutes: z.number(),
      hardSetsPerMuscle: Range,
      rampInHardSetsPerMuscle: Range.describe('First week of a new programme'),
      intensityCap: z.enum(['low', 'moderate', 'high']),
    }),
    indicators: z
      .object({
        bmi: z.number(),
        bmiCategory: z.enum(['underweight', 'normal', 'overweight', 'obese']),
        healthyWeightKg: Range,
        waistCm: z.number().nullable(),
        waistRisk: z.enum(['low', 'increased']).nullable(),
        waistToHeightRatio: z.number().nullable(),
      })
      .describe('Screening indicators with Asian/Indian cut-offs; not a diagnosis'),
    goalEstimate: z.object({ targetWeightKg: z.number(), weeks: z.number() }).nullable(),
    display: z.object({
      showCalorieNumbers: z
        .boolean()
        .describe('False when screening says numbers should be hidden by default'),
    }),
    notes: z.array(z.object({ code: z.enum(NOTE_CODES), message: z.string() })),
  })
  .meta({ id: 'TargetsResult' });

const TargetsSchema = TargetsResultSchema.extend({
  id: z.string(),
  effectiveFrom: z.string(),
  reason: z.enum(TARGET_REASONS),
  inputs: TargetInputsSchema,
}).meta({ id: 'Targets' });

const CurrentTargetsSchema = TargetsSchema.extend({
  safety: z.object({
    riskLevel: z.enum(RISK_LEVELS),
    requiresClearance: z.boolean(),
    healthQuestionnaireAnswered: z.boolean(),
  }),
}).meta({ id: 'CurrentTargets' });

const HistoryQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(100).optional(),
});

const HistoryResponse = z
  .object({ items: z.array(TargetsSchema), nextCursor: z.string().nullable() })
  .meta({ id: 'TargetsHistory' });

export const PreviewRequest = z
  .object({
    basics: z
      .object({ sexForCalc: z.enum(SEXES) })
      .partial()
      .strict(),
    body: BodyStep.partial(),
    goal: z
      .object({
        goal: z.enum(GOALS).optional(),
        /** `null` clears the target weight for the preview. */
        targetWeightKg: GoalStep.shape.targetWeightKg.unwrap().nullable().optional(),
      })
      .strict(),
    activity: z
      .object({ activityLevel: z.enum(ACTIVITY_LEVELS), experience: z.enum(EXPERIENCE_LEVELS) })
      .partial()
      .strict(),
    workout: z
      .object({
        daysPerWeek: z.number().int().min(1).max(7),
        sessionMinutes: z.union(SESSION_MINUTES.map((m) => z.literal(m))),
      })
      .partial()
      .strict(),
  })
  .partial()
  .strict()
  .meta({
    id: 'TargetsPreviewRequest',
    example: { body: { currentWeightKg: 64 }, activity: { activityLevel: 'moderate' } },
  });

const PreviewResponse = z
  .object({
    inputs: TargetInputsSchema,
    targets: TargetsResultSchema,
    current: TargetsSchema.nullable(),
    changes: z
      .object({
        calories: z.number(),
        proteinG: z.number(),
        carbsG: z.number(),
        fatG: z.number(),
        waterMl: z.number(),
        weeklyWeightChangeKg: z.number(),
      })
      .nullable()
      .describe('Preview minus current; null before onboarding is complete'),
  })
  .meta({ id: 'TargetsPreview' });

export function targetsRouter(deps: {
  targets: TargetsService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
}): Router {
  const router = Router();
  router.use('/targets', noStore, deps.requireAuth);
  const previewLimit = deps.limiter('targets-preview', { limit: 60, windowMs: 60_000 });

  router.get('/targets/current', async (req, res) => {
    res.json(await deps.targets.current(authOf(req).userId, resolveLocale(req)));
  });

  router.get('/targets/history', async (req, res) => {
    const { query } = validateRequest(req, { query: HistoryQuery });
    res.json(await deps.targets.history(authOf(req).userId, query, resolveLocale(req)));
  });

  router.post('/targets/preview', previewLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: PreviewRequest });
    res.json(await deps.targets.preview(authOf(req).userId, body, resolveLocale(req)));
  });

  return router;
}

export function registerTargetsOpenApi(registry: ApiRegistry): void {
  const tags = ['Targets'];
  const unauthorized = problemResponse('Not signed in');
  registry.registerPath({
    method: 'get',
    path: '/v1/targets/current',
    tags,
    security: secured,
    summary: 'Current daily targets (calories, macros, water, training), recomputed if stale',
    responses: {
      200: { description: 'Current targets', ...jsonContent(CurrentTargetsSchema) },
      401: unauthorized,
      409: problemResponse('Onboarding not finished (ONBOARDING_INCOMPLETE)'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/targets/history',
    tags,
    security: secured,
    summary: 'Past targets, newest first',
    request: { query: HistoryQuery },
    responses: {
      200: { description: 'A page of history', ...jsonContent(HistoryResponse) },
      400: problemResponse('VALIDATION_FAILED'),
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/targets/preview',
    tags,
    security: secured,
    summary: 'What-if: targets for changed inputs, compared with current. Nothing is saved.',
    request: { body: { required: true, ...jsonContent(PreviewRequest) } },
    responses: {
      200: { description: 'Preview', ...jsonContent(PreviewResponse) },
      400: problemResponse(
        'VALIDATION_FAILED (including safety rules such as underweight targets)',
      ),
      401: unauthorized,
      409: problemResponse('Profile steps needed for a calculation are missing'),
      429: problemResponse('RATE_LIMITED'),
    },
  });
}
