import { GenerationViewSchema } from '../../ai/generation/provenance.js';
import { z } from 'zod';
import { GOALS } from '../../engine/vocab.js';
import { BUILDER_NOTES } from '../../engine/workout/builder.js';
import { DAY_FOCUSES } from '../../engine/workout/plan.js';
import { PR_TYPES, SUGGESTION_KINDS } from '../../engine/workout/index.js';
import { PLAN_ISSUE_CODES } from '../../engine/workout/validator.js';
import {
  EXERCISE_EQUIPMENT,
  EXERCISE_LOCATIONS,
  IMPACT_LEVELS,
  MECHANICS,
  MOVEMENT_PATTERNS,
  MUSCLES,
  PROGRESSION_SCHEMES,
  SET_TYPES,
  SPLITS,
  TRACKING_TYPES,
} from '../../engine/workout/vocab.js';
import { PLAN_SOURCES, PLAN_STATUSES } from './workout-plan.model.js';
import { SESSION_STATUSES } from './workout-session.model.js';

export const ObjectIdString = z.string().regex(/^[0-9a-f]{24}$/, 'must be a 24-character hex id');
export const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'must be a real date');
/** ULID, as generated on the device. */
const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a ULID');
const Range = (min: number, max: number) =>
  z.tuple([z.number().int().min(min).max(max), z.number().int().min(min).max(max)]);

// ---------- Exercises ----------

export const ExerciseSummarySchema = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    primaryMuscles: z.array(z.enum(MUSCLES)),
    secondaryMuscles: z.array(z.enum(MUSCLES)),
    movementPattern: z.enum(MOVEMENT_PATTERNS),
    equipment: z.array(z.enum(EXERCISE_EQUIPMENT)),
    location: z.array(z.enum(EXERCISE_LOCATIONS)),
    difficulty: z.number().int(),
    impact: z.enum(IMPACT_LEVELS),
    mechanics: z.enum(MECHANICS),
    unilateral: z.boolean(),
    trackingType: z.enum(TRACKING_TYPES),
    thumbnailUrl: z.string().nullable(),
  })
  .meta({ id: 'ExerciseSummary' });

const ExclusionReasonSchema = z
  .object({ kind: z.enum(['contraindicated', 'impact', 'equipment', 'location', 'difficulty']) })
  .catchall(z.unknown());

export const ExerciseSearchItemSchema = ExerciseSummarySchema.extend({
  safeForUser: z.boolean().optional().describe('Absent before onboarding is complete'),
  fitsSetup: z.boolean().optional(),
  reasons: z.array(ExclusionReasonSchema).optional(),
}).meta({ id: 'ExerciseSearchItem' });

export const ExerciseSearchQuery = z.object({
  q: z.string().trim().max(60).optional(),
  muscle: z.enum(MUSCLES).optional(),
  pattern: z.enum(MOVEMENT_PATTERNS).optional(),
  equipment: z.enum([...EXERCISE_EQUIPMENT, 'none']).optional(),
  location: z.enum(EXERCISE_LOCATIONS).optional(),
  maxDifficulty: z.coerce.number().int().min(1).max(5).optional(),
  suitableOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().max(40).optional(),
});

export const ExerciseSearchResponse = z
  .object({
    items: z.array(ExerciseSearchItemSchema),
    total: z.number().int(),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'ExerciseSearchResult' });

export const ExerciseDetailSchema = ExerciseSummarySchema.extend({
  aliases: z.array(z.string()),
  instructions: z.array(z.string()),
  cues: z.array(z.string()),
  commonMistakes: z.array(z.string()),
  media: z.object({
    thumbnailUrl: z.string().nullable(),
    imageUrls: z.array(z.string()),
    videoUrl: z.string().nullable(),
    license: z.string(),
  }),
  regressions: z.array(ExerciseSummarySchema),
  progressions: z.array(ExerciseSummarySchema),
  alternatives: z.array(ExerciseSummarySchema),
  updatedAt: z.string(),
}).meta({ id: 'ExerciseDetail' });

export const UserExerciseDetailSchema = ExerciseDetailSchema.extend({
  safeForUser: z.boolean().nullable(),
  fitsSetup: z.boolean().nullable(),
  reasons: z.array(ExclusionReasonSchema),
}).meta({ id: 'UserExerciseDetail' });

// ---------- Plans ----------

const PlanIssueSchema = z
  .object({
    code: z.enum(PLAN_ISSUE_CODES),
    path: z.string(),
    params: z.record(z.string(), z.unknown()).optional(),
    message: z.string(),
  })
  .meta({ id: 'PlanIssue' });

const PlanItemViewSchema = z.object({
  itemId: z.string(),
  exerciseId: z.string(),
  exercise: ExerciseSummarySchema.nullable(),
  order: z.number().int(),
  supersetGroup: z.string().nullable(),
  sets: z.number().int(),
  repRange: z.tuple([z.number(), z.number()]).nullable(),
  durationSecRange: z.tuple([z.number(), z.number()]).nullable(),
  targetRpe: z.number().nullable(),
  restSec: z.number(),
  startingLoadKg: z.number().nullable(),
  notes: z.string().nullable(),
  progression: z.object({
    scheme: z.enum(PROGRESSION_SCHEMES),
    incrementKg: z.number().nullable(),
  }),
});

const ScheduleEntrySchema = z
  .object({
    weekday: z.number().int().min(0).max(6).describe('0 = Sunday … 6 = Saturday'),
    dayIndex: z.number().int().min(0).max(6),
  })
  .strict();

export const PlanSchema = z
  .object({
    id: z.string(),
    status: z.enum(PLAN_STATUSES),
    source: z.enum(PLAN_SOURCES),
    generation: GenerationViewSchema.nullable().describe(
      'How an AI generation job made this plan; null for template, starter and custom plans',
    ),
    name: z.string(),
    goal: z.enum(GOALS),
    split: z.enum([...SPLITS, 'custom']),
    startLocalDate: z.string(),
    weeks: z.number().int(),
    schedule: z.array(ScheduleEntrySchema),
    days: z.array(
      z.object({
        dayIndex: z.number().int(),
        title: z.string(),
        focus: z.enum(DAY_FOCUSES),
        focusMuscles: z.array(z.enum(MUSCLES)),
        estimatedMinutes: z.number().int(),
        items: z.array(PlanItemViewSchema),
      }),
    ),
    notes: z.array(z.object({ code: z.enum(BUILDER_NOTES), message: z.string() })),
    validation: z
      .object({
        valid: z.boolean(),
        errors: z.array(PlanIssueSchema),
        warnings: z.array(PlanIssueSchema),
        weeklyMuscleSets: z.record(z.string(), z.number()),
      })
      .nullable()
      .describe('Checked against your current profile and health answers; null before onboarding'),
    version: z.number().int(),
    etag: z.string().describe('Send as If-Match when editing'),
    activatedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'WorkoutPlan' });

const PlanItemInputSchema = z
  .object({
    itemId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,40}$/)
      .optional(),
    exerciseId: ObjectIdString,
    supersetGroup: z.string().max(4).optional(),
    sets: z.number().int().min(1).max(10),
    repRange: Range(1, 100).optional(),
    durationSecRange: Range(5, 7200).optional(),
    targetRpe: z.number().min(5).max(10).multipleOf(0.5).optional(),
    restSec: z.number().int().min(15).max(600),
    startingLoadKg: z.number().min(0).max(500).optional(),
    notes: z.string().trim().max(200).optional(),
  })
  .strict();

const PlanDayInputSchema = z
  .object({
    dayIndex: z.number().int().min(0).max(6),
    title: z.string().trim().min(1).max(40),
    items: z.array(PlanItemInputSchema).max(15),
  })
  .strict();

const planInputShape = {
  name: z.string().trim().min(1).max(60),
  goal: z.enum(GOALS).optional(),
  weeks: z.number().int().min(1).max(52).optional(),
  schedule: z.array(ScheduleEntrySchema).min(1).max(7),
  days: z.array(PlanDayInputSchema).min(1).max(7),
};

export const CreatePlanRequest = z
  .object({ ...planInputShape, activate: z.boolean().default(false) })
  .strict()
  .meta({
    id: 'CreateWorkoutPlanRequest',
    example: {
      name: 'My home plan',
      schedule: [
        { weekday: 1, dayIndex: 0 },
        { weekday: 4, dayIndex: 0 },
      ],
      days: [
        {
          dayIndex: 0,
          title: 'Full body',
          items: [
            {
              exerciseId: '665f1c2e8a1b2c3d4e5f6a7b',
              sets: 3,
              repRange: [10, 15],
              restSec: 60,
              targetRpe: 7,
            },
          ],
        },
      ],
      activate: true,
    },
  });

export const UpdatePlanRequest = z
  .object(planInputShape)
  .partial()
  .strict()
  .meta({ id: 'UpdateWorkoutPlanRequest', example: { name: 'Renamed plan' } });

export const SwapRequest = z
  .object({ exerciseId: ObjectIdString })
  .strict()
  .meta({ id: 'SwapExerciseRequest', example: { exerciseId: '665f1c2e8a1b2c3d4e5f6a7b' } });

export const PlanIdParams = z.object({ id: ObjectIdString });
export const PlanItemParams = z.object({ id: ObjectIdString, itemId: z.string().max(40) });

export const PlanListQuery = z.object({
  status: z.enum(PLAN_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(100).optional(),
});

export const PlanListResponse = z
  .object({
    items: z.array(
      z.object({
        id: z.string(),
        status: z.enum(PLAN_STATUSES),
        source: z.enum(PLAN_SOURCES),
        name: z.string(),
        goal: z.enum(GOALS),
        split: z.string(),
        daysPerWeek: z.number().int(),
        startLocalDate: z.string(),
        weeks: z.number().int(),
        version: z.number().int(),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'WorkoutPlanList' });

export const AlternativesResponse = z
  .object({ current: ExerciseSummarySchema, alternatives: z.array(ExerciseSummarySchema) })
  .meta({ id: 'ExerciseAlternatives' });

// ---------- Sessions ----------

const SetInputSchema = z
  .object({
    clientSetId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    setType: z.enum(SET_TYPES),
    weightKg: z.number().min(0).max(500).optional(),
    reps: z.number().int().min(0).max(500).optional(),
    durationSec: z.number().int().min(0).max(14_400).optional(),
    distanceM: z.number().min(0).max(100_000).optional(),
    rpe: z.number().min(1).max(10).multipleOf(0.5).optional(),
    completedAt: z.coerce.date().optional(),
  })
  .strict();

export const SessionInputSchema = z
  .object({
    clientId: Ulid,
    planId: ObjectIdString.optional(),
    dayIndex: z.number().int().min(0).max(6).optional(),
    localDate: LocalDate.optional(),
    startedAt: z.coerce.date(),
    endedAt: z.coerce.date().optional(),
    status: z.enum(SESSION_STATUSES),
    exercises: z
      .array(
        z
          .object({
            exerciseId: ObjectIdString,
            itemId: z.string().max(40).optional(),
            notes: z.string().trim().max(300).optional(),
            sets: z.array(SetInputSchema).max(50),
          })
          .strict(),
      )
      .max(40),
    perceivedEffort: z.number().int().min(1).max(10).optional(),
    mood: z.number().int().min(1).max(5).optional(),
    notes: z.string().trim().max(1000).optional(),
    clientUpdatedAt: z.coerce.date(),
  })
  .strict();

export const SyncRequest = z
  .object({ sessions: z.array(SessionInputSchema).min(1).max(20) })
  .strict()
  .meta({
    id: 'WorkoutSyncRequest',
    example: {
      sessions: [
        {
          clientId: '01JFZ3W8T6Q2V9X4K7M1N5P8RC',
          localDate: '2026-12-23',
          startedAt: '2026-12-23T01:30:00.000Z',
          endedAt: '2026-12-23T02:15:00.000Z',
          status: 'completed',
          exercises: [
            {
              exerciseId: '665f1c2e8a1b2c3d4e5f6a7b',
              sets: [
                { clientSetId: 's1', setType: 'working', weightKg: 20, reps: 12, rpe: 7 },
                { clientSetId: 's2', setType: 'working', weightKg: 20, reps: 11, rpe: 8 },
              ],
            },
          ],
          clientUpdatedAt: '2026-12-23T02:15:00.000Z',
        },
      ],
    },
  });

const TotalsSchema = z.object({
  volumeKg: z.number(),
  setCount: z.number().int(),
  durationMin: z.number().int(),
  muscleSets: z.record(z.string(), z.number()),
});

export const SyncResponse = z
  .object({
    results: z.array(
      z.object({
        clientId: z.string(),
        status: z.enum(['created', 'updated', 'unchanged', 'stale', 'rejected']),
        id: z.string().nullable(),
        totals: TotalsSchema.nullable(),
        errors: z.array(z.object({ path: z.string(), message: z.string() })),
      }),
    ),
    newRecords: z.array(
      z.object({
        exerciseId: z.string(),
        exerciseName: z.string(),
        type: z.enum(PR_TYPES),
        value: z.number(),
        unit: z.enum(['kg', 'reps', 'sec', 'm']),
        sessionId: z.string(),
        clientId: z.string(),
      }),
    ),
  })
  .meta({ id: 'WorkoutSyncResult' });

const SessionSummarySchema = z.object({
  id: z.string(),
  clientId: z.string(),
  planId: z.string().nullable(),
  dayIndex: z.number().int().nullable(),
  localDate: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  status: z.enum(SESSION_STATUSES),
  totals: TotalsSchema,
  syncedAt: z.string(),
});

const SetViewSchema = z.object({
  clientSetId: z.string(),
  setType: z.enum(SET_TYPES),
  weightKg: z.number().nullable(),
  reps: z.number().nullable(),
  durationSec: z.number().nullable(),
  distanceM: z.number().nullable(),
  rpe: z.number().nullable(),
  completedAt: z.string().nullable(),
});

export const SessionListQuery = z.object({
  from: LocalDate.optional(),
  to: LocalDate.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(100).optional(),
});

export const SessionListResponse = z
  .object({ items: z.array(SessionSummarySchema), nextCursor: z.string().nullable() })
  .meta({ id: 'WorkoutSessionList' });

export const SessionDetailSchema = SessionSummarySchema.extend({
  exercises: z.array(
    z.object({
      exerciseId: z.string(),
      exercise: ExerciseSummarySchema.nullable(),
      itemId: z.string().nullable(),
      order: z.number().int(),
      notes: z.string().nullable(),
      sets: z.array(SetViewSchema),
    }),
  ),
  perceivedEffort: z.number().nullable(),
  mood: z.number().nullable(),
  notes: z.string().nullable(),
}).meta({ id: 'WorkoutSession' });

export const IdParams = z.object({ id: ObjectIdString });
export const ExerciseRefParams = z.object({ idOrSlug: z.string().min(1).max(80) });

const RecordSchema = z.object({
  type: z.enum(PR_TYPES),
  value: z.number(),
  unit: z.enum(['kg', 'reps', 'sec', 'm']),
  achievedAt: z.string(),
  sessionId: z.string(),
});

export const HistoryQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const ExerciseHistoryResponse = z
  .object({
    exercise: ExerciseSummarySchema,
    entries: z.array(
      z.object({
        sessionId: z.string(),
        date: z.string(),
        sets: z.array(SetViewSchema),
        workingSets: z.number().int(),
        volumeKg: z.number(),
        bestE1rmKg: z.number().nullable(),
        maxWeightKg: z.number().nullable(),
      }),
    ),
    records: z.array(RecordSchema),
  })
  .meta({ id: 'ExerciseHistory' });

export const RecordsResponse = z
  .object({
    items: z.array(
      z.object({
        exercise: ExerciseSummarySchema,
        records: z.array(RecordSchema),
        latestAt: z.string(),
      }),
    ),
  })
  .meta({ id: 'PersonalRecords' });

// ---------- Today / calendar / suggestions / volume ----------

const SuggestionSchema = z.object({
  kind: z.enum(SUGGESTION_KINDS),
  sets: z.number().int(),
  weightKg: z.number().optional(),
  reps: z.tuple([z.number(), z.number()]).optional(),
  durationSec: z.number().optional(),
  progressionExerciseId: z.string().optional(),
  progressionExercise: ExerciseSummarySchema.nullable(),
  basedOn: z.array(z.string()),
});

const ScheduledItemSchema = z.object({
  itemId: z.string(),
  exerciseId: z.string(),
  exercise: ExerciseSummarySchema.nullable(),
  order: z.number().int(),
  plannedSets: z.number().int(),
  sets: z.number().int().describe('Sets for this week (week 1 is a ramp-in at ~60 %)'),
  repRange: z.tuple([z.number(), z.number()]).nullable(),
  durationSecRange: z.tuple([z.number(), z.number()]).nullable(),
  targetRpe: z.number().nullable(),
  restSec: z.number(),
  notes: z.string().nullable(),
  lastPerformance: z
    .object({ sessionId: z.string(), date: z.string(), sets: z.array(SetViewSchema) })
    .nullable(),
  suggestion: SuggestionSchema.nullable(),
});

export const TodayResponse = z
  .object({
    date: z.string(),
    weekday: z.number().int(),
    planId: z.string(),
    planWeek: z.number().int(),
    rampIn: z.boolean(),
    scheduled: z.boolean(),
    day: z
      .object({
        dayIndex: z.number().int(),
        title: z.string(),
        focus: z.enum(DAY_FOCUSES),
        focusMuscles: z.array(z.enum(MUSCLES)),
        estimatedMinutes: z.number().int(),
        items: z.array(ScheduledItemSchema),
      })
      .nullable(),
    sessions: z.array(
      z.object({
        id: z.string(),
        clientId: z.string(),
        status: z.enum(SESSION_STATUSES),
        dayIndex: z.number().int().nullable(),
      }),
    ),
    nextWorkout: z
      .object({ date: z.string(), dayIndex: z.number().int(), title: z.string() })
      .nullable(),
  })
  .meta({ id: 'TodayWorkout' });

export const CalendarQuery = z.object({ from: LocalDate, to: LocalDate });

export const CalendarResponse = z
  .object({
    from: z.string(),
    to: z.string(),
    planId: z.string().nullable(),
    days: z.array(
      z.object({
        date: z.string(),
        scheduled: z.object({ dayIndex: z.number().int(), title: z.string() }).nullable(),
        sessions: z.array(
          z.object({
            id: z.string(),
            status: z.enum(SESSION_STATUSES),
            dayIndex: z.number().int().nullable(),
            setCount: z.number().int(),
            durationMin: z.number().int(),
          }),
        ),
      }),
    ),
  })
  .meta({ id: 'WorkoutCalendar' });

export const SuggestionsResponse = z
  .object({
    planId: z.string(),
    planWeek: z.number().int(),
    days: z.array(
      z.object({
        dayIndex: z.number().int(),
        title: z.string(),
        items: z.array(ScheduledItemSchema),
      }),
    ),
  })
  .meta({ id: 'OverloadSuggestions' });

export const VolumeQuery = z.object({ weeks: z.coerce.number().int().min(1).max(26).default(4) });

export const VolumeResponse = z
  .object({
    target: z.object({ min: z.number(), max: z.number() }).nullable(),
    weeks: z.array(
      z.object({
        weekStart: z.string(),
        sessions: z.number().int(),
        setCount: z.number().int(),
        volumeKg: z.number(),
        muscleSets: z.record(z.string(), z.number()),
      }),
    ),
  })
  .meta({ id: 'WeeklyVolume' });
