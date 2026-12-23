import { z } from 'zod';
import { INSIGHT_CODES } from '../../engine/progress/insights.js';
import { WEIGHT_STATEMENTS, GOAL_PACE } from '../../engine/progress/weight.js';
import { LocalDate, ObjectIdString } from '../workouts/workout.schemas.js';
import { NOTIFICATION_CATEGORIES, PUSH_PLATFORMS } from './notification.models.js';
import { METRIC_SOURCES } from './progress.models.js';

const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a ULID');
const Source = z.enum(METRIC_SOURCES);
const HHMM = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'must be HH:MM (24 h)');
const SyncStatus = z.enum(['created', 'updated', 'unchanged', 'stale', 'rejected']);
const FieldErrors = z.array(z.object({ path: z.string(), message: z.string() }));
const measurement = (desc: string) => z.number().optional().describe(desc);

// ---------- Sync ----------

export const BodyMetricInputSchema = z
  .object({
    clientId: Ulid,
    measuredAt: z.coerce.date(),
    localDate: LocalDate.optional(),
    weightKg: measurement('30–300'),
    waistCm: measurement('40–200'),
    chestCm: measurement('50–200'),
    armCm: measurement('15–70'),
    hipCm: measurement('50–200'),
    thighCm: measurement('25–120'),
    neckCm: measurement('20–70'),
    bodyFatPct: measurement('3–70'),
    note: z.string().max(1000).optional().describe('At most 280 characters are accepted'),
    source: Source.default('manual'),
    deleted: z.boolean().optional(),
    clientUpdatedAt: z.coerce.date(),
  })
  .strict();

export const SleepInputSchema = z
  .object({
    clientId: Ulid,
    localDate: LocalDate.optional().describe('The date you woke up; required without wakeAt'),
    hours: z.number().describe('0.5–16 hours asleep'),
    quality: z.number().int().optional().describe('1 (poor) – 5 (great)'),
    bedAt: z.coerce.date().optional(),
    wakeAt: z.coerce.date().optional(),
    source: Source.default('manual'),
    deleted: z.boolean().optional(),
    clientUpdatedAt: z.coerce.date(),
  })
  .strict();

export const StepInputSchema = z
  .object({
    localDate: LocalDate,
    source: Source.default('manual'),
    count: z.number().int().describe('0–100000'),
    deleted: z.boolean().optional(),
    clientUpdatedAt: z.coerce.date(),
  })
  .strict();

export const ProgressSyncRequest = z
  .object({
    bodyMetrics: z.array(BodyMetricInputSchema).max(100).default([]),
    sleep: z.array(SleepInputSchema).max(100).default([]),
    steps: z.array(StepInputSchema).max(100).default([]),
  })
  .strict()
  .refine((b) => b.bodyMetrics.length + b.sleep.length + b.steps.length > 0, {
    error: 'send at least one entry',
  })
  .meta({
    id: 'ProgressSyncRequest',
    example: {
      bodyMetrics: [
        {
          clientId: '01JFZ3W8T6Q2V9X4K7M1N5P8RD',
          measuredAt: '2026-12-24T01:30:00.000Z',
          localDate: '2026-12-24',
          weightKg: 68.4,
          waistCm: 82,
          source: 'manual',
          clientUpdatedAt: '2026-12-24T01:30:00.000Z',
        },
      ],
      sleep: [
        {
          clientId: '01JFZ3W8T6Q2V9X4K7M1N5P8RE',
          hours: 7.2,
          quality: 4,
          bedAt: '2026-12-23T17:15:00.000Z',
          wakeAt: '2026-12-24T00:45:00.000Z',
          source: 'manual',
          clientUpdatedAt: '2026-12-24T01:00:00.000Z',
        },
      ],
      steps: [
        {
          localDate: '2026-12-23',
          source: 'health_connect',
          count: 8412,
          clientUpdatedAt: '2026-12-24T01:00:00.000Z',
        },
      ],
    },
  });

export const BodyMetricSchema = z
  .object({
    id: z.string(),
    clientId: z.string(),
    measuredAt: z.date(),
    localDate: z.string(),
    weightKg: z.number().nullable(),
    waistCm: z.number().nullable(),
    chestCm: z.number().nullable(),
    armCm: z.number().nullable(),
    hipCm: z.number().nullable(),
    thighCm: z.number().nullable(),
    neckCm: z.number().nullable(),
    bodyFatPct: z.number().nullable(),
    note: z.string().nullable(),
    source: Source,
    deleted: z.boolean(),
    updatedAt: z.date(),
  })
  .meta({ id: 'BodyMetric' });

export const SleepLogSchema = z
  .object({
    id: z.string(),
    clientId: z.string(),
    localDate: z.string(),
    hours: z.number(),
    quality: z.number().nullable(),
    bedAt: z.date().nullable(),
    wakeAt: z.date().nullable(),
    source: Source,
    deleted: z.boolean(),
    updatedAt: z.date(),
  })
  .meta({ id: 'SleepLog' });

export const ProgressSyncResponse = z
  .object({
    bodyResults: z.array(
      z.object({
        clientId: z.string(),
        status: SyncStatus,
        id: z.string().nullable(),
        entry: BodyMetricSchema.nullable().describe('The stored entry; null when rejected'),
        errors: FieldErrors,
      }),
    ),
    sleepResults: z.array(
      z.object({
        clientId: z.string(),
        status: SyncStatus,
        id: z.string().nullable(),
        entry: SleepLogSchema.nullable().describe('The stored entry; null when rejected'),
        errors: FieldErrors,
      }),
    ),
    stepResults: z.array(
      z.object({
        key: z.string().describe('localDate:source'),
        status: SyncStatus,
        errors: FieldErrors,
      }),
    ),
    profileWeightKg: z
      .number()
      .nullable()
      .describe('Profile weight after the sync when a weigh-in changed (targets recompute)'),
    newBadges: z.array(z.string()).describe('Badge codes earned by this sync'),
  })
  .meta({ id: 'ProgressSyncResult' });

// ---------- Lists ----------

export const RangeQuery = z.object({
  from: LocalDate.optional().describe('Default: 90 days ago'),
  to: LocalDate.optional().describe('Default: today in your time zone; at most 400 days'),
});

export const BodyMetricListResponse = z
  .object({
    from: z.string(),
    to: z.string(),
    items: z.array(BodyMetricSchema),
    latestWeight: BodyMetricSchema.nullable().describe('Latest weigh-in overall'),
  })
  .meta({ id: 'BodyMetricList' });

export const SleepListResponse = z
  .object({ from: z.string(), to: z.string(), items: z.array(SleepLogSchema) })
  .meta({ id: 'SleepList' });

export const StepDaySchema = z.object({
  localDate: z.string(),
  count: z.number(),
  source: Source.describe('health_connect wins over manual for the same day'),
});

export const StepListResponse = z
  .object({ from: z.string(), to: z.string(), days: z.array(StepDaySchema) })
  .meta({ id: 'StepList' });

export const IdParams = z.object({ id: ObjectIdString });

// ---------- Streaks and badges ----------

const StreakSchema = z.object({
  current: z.number(),
  longest: z.number(),
  lastLocalDate: z.string().nullable(),
});

export const StreaksSchema = z
  .object({
    workout: StreakSchema.extend({
      freezesUsedThisWeek: z.number().describe('One missed scheduled day per week is forgiven'),
    }),
    logging: StreakSchema,
    water: StreakSchema.nullable().describe('Null when the water target is hidden'),
  })
  .meta({ id: 'Streaks' });

export const BadgesResponse = z
  .object({
    earnedCount: z.number(),
    total: z.number(),
    items: z.array(
      z.object({
        code: z.string(),
        category: z.string(),
        icon: z.string(),
        title: z.string(),
        description: z.string(),
        metric: z.string(),
        threshold: z.number(),
        current: z.number(),
        progress: z.number().describe('0–1'),
        earned: z.boolean(),
        earnedAt: z.date().nullable(),
      }),
    ),
  })
  .meta({ id: 'Badges' });

// ---------- Summary ----------

export const SummaryQuery = z.object({
  range: z.enum(['week', 'month']).default('week'),
  date: LocalDate.optional().describe('Any day in the week/month; default today'),
});

const InsightSchema = z.object({
  code: z.enum(INSIGHT_CODES),
  tone: z.enum(['positive', 'neutral', 'attention']),
  params: z.record(z.string(), z.number()),
  message: z.string(),
});

export const SummarySchema = z
  .object({
    range: z.enum(['week', 'month']),
    from: z.string(),
    to: z.string(),
    elapsedTo: z.string(),
    elapsedDays: z.number(),
    timezone: z.string(),
    engineVersion: z.string(),
    display: z.object({ showCalorieNumbers: z.boolean(), showWaterTarget: z.boolean() }),
    weight: z.object({
      windowFrom: z.string(),
      points: z.array(
        z.object({
          localDate: z.string(),
          weightKg: z.number(),
          emaKg: z.number(),
          bandLowKg: z.number().nullable(),
          bandHighKg: z.number().nullable(),
        }),
      ),
      latestKg: z.number().nullable(),
      emaKg: z.number().nullable(),
      rateKgPerWeek: z.number().nullable(),
      ci95KgPerWeek: z.object({ min: z.number(), max: z.number() }).nullable(),
      n: z.number(),
      spanDays: z.number(),
      statement: z.enum(WEIGHT_STATEMENTS),
      confidence: z.enum(['low', 'normal']).nullable(),
      pace: z.enum(GOAL_PACE),
      plannedKgPerWeek: z.number().nullable(),
      goal: z.string().nullable(),
      message: z.string(),
    }),
    intake: z
      .object({
        targets: z.object({
          kcal: z.number().nullable(),
          kcalRange: z.object({ min: z.number(), max: z.number() }).nullable(),
          proteinG: z.number(),
        }),
        days: z.array(
          z.object({
            localDate: z.string(),
            logged: z.boolean(),
            kcal: z.number().nullable(),
            kcalPct: z.number().nullable(),
            inRange: z.boolean().nullable(),
            proteinG: z.number().nullable(),
            proteinPct: z.number().nullable(),
            proteinMet: z.boolean().nullable(),
          }),
        ),
        loggedDays: z.number(),
        avgKcal: z.number().nullable(),
        avgProteinG: z.number().nullable(),
        daysInRange: z.number().nullable(),
        daysAboveRange: z.number().nullable(),
        daysBelowRange: z.number().nullable(),
        daysProteinMet: z.number(),
      })
      .nullable()
      .describe('Null before onboarding is complete; calorie fields are null when hidden'),
    water: z.object({
      targetMl: z.number().nullable(),
      days: z.array(
        z.object({ localDate: z.string(), ml: z.number(), met: z.boolean().nullable() }),
      ),
      daysLogged: z.number(),
      daysMet: z.number().nullable(),
      avgMl: z.number().nullable(),
    }),
    workouts: z.object({
      adherence: z.object({
        scheduled: z.number(),
        done: z.number(),
        extra: z.number(),
        pct: z.number().nullable(),
      }),
      sessions: z.number(),
      setCount: z.number(),
      volumeKg: z.number(),
      durationMin: z.number(),
      setsPerMuscle: z.record(z.string(), z.number()),
      hardSetsPerMuscleTarget: z.object({ min: z.number(), max: z.number() }).nullable(),
      e1rm: z.array(
        z.object({
          exerciseId: z.string(),
          name: z.string().nullable(),
          points: z.array(z.object({ localDate: z.string(), e1rmKg: z.number() })),
          firstKg: z.number(),
          bestKg: z.number(),
          lastKg: z.number(),
          changeKg: z.number().nullable(),
          changePct: z.number().nullable(),
        }),
      ),
    }),
    personalRecords: z.array(
      z.object({
        exerciseId: z.string(),
        name: z.string().nullable(),
        type: z.string(),
        value: z.number(),
        unit: z.string(),
        localDate: z.string(),
      }),
    ),
    sleep: z.object({
      nights: z.number(),
      avgHours: z.number().nullable(),
      avgQuality: z.number().nullable(),
    }),
    steps: z.object({
      days: z.array(StepDaySchema),
      daysLogged: z.number(),
      avgSteps: z.number().nullable(),
      totalSteps: z.number(),
    }),
    streaks: StreaksSchema,
    badges: z.array(
      z.object({ code: z.string(), earnedAt: z.date(), title: z.string(), icon: z.string() }),
    ),
    heatmap: z.array(
      z.object({
        localDate: z.string(),
        workout: z.boolean(),
        logged: z.boolean(),
        water: z.boolean(),
        level: z.number().describe('0–3'),
      }),
    ),
    insights: z.array(InsightSchema),
  })
  .meta({ id: 'ProgressSummary' });

export const ExportQuery = z.object({ from: LocalDate, to: LocalDate });
export const ReportPdfQuery = SummaryQuery;

// ---------- Weekly reports ----------

const HeadlineSchema = InsightSchema.nullable();

export const WeeklyReportListResponse = z
  .object({
    items: z.array(
      z.object({
        weekStart: z.string(),
        weekEnd: z.string(),
        generatedAt: z.date(),
        headline: HeadlineSchema,
      }),
    ),
  })
  .meta({ id: 'WeeklyReportList' });

export const WeeklyReportParams = z.object({ weekStart: LocalDate });
export const WeeklyReportSchema = z
  .object({
    weekStart: z.string(),
    weekEnd: z.string(),
    generatedAt: z.date(),
    headline: HeadlineSchema,
    summary: SummarySchema,
  })
  .meta({ id: 'WeeklyReport' });

// ---------- Notifications ----------

export const PushTokenRequest = z
  .object({
    token: z.string().min(10).max(250).describe('Expo push token: ExponentPushToken[…]'),
    platform: z.enum(PUSH_PLATFORMS),
  })
  .strict()
  .meta({
    id: 'PushTokenRequest',
    example: { token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]', platform: 'android' },
  });

export const PushTokenDeleteRequest = z
  .object({ token: z.string().min(10).max(250) })
  .strict()
  .meta({
    id: 'PushTokenDeleteRequest',
    example: { token: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]' },
  });

const CategoryPrefSchema = z.object({
  enabled: z.boolean().describe('Show in the inbox (reminders: send at all)'),
  push: z.boolean().describe('Also send a push to your devices'),
  time: z.string().nullable().describe('Local HH:MM for reminders; null for event categories'),
});

export const PreferencesSchema = z
  .object({
    categories: z.object(
      Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, CategoryPrefSchema])) as Record<
        (typeof NOTIFICATION_CATEGORIES)[number],
        typeof CategoryPrefSchema
      >,
    ),
    quietHours: z.object({ start: z.string(), end: z.string() }),
  })
  .meta({ id: 'NotificationPreferences' });

export const PreferencesPatch = z
  .object({
    categories: z
      .object(
        Object.fromEntries(
          NOTIFICATION_CATEGORIES.map((c) => [
            c,
            z
              .object({
                enabled: z.boolean().optional(),
                push: z.boolean().optional(),
                time: HHMM.optional(),
              })
              .strict()
              .optional(),
          ]),
        ),
      )
      .strict()
      .optional(),
    quietHours: z.object({ start: HHMM, end: HHMM }).strict().optional(),
  })
  .strict()
  .meta({
    id: 'NotificationPreferencesPatch',
    example: {
      categories: { workout_reminder: { enabled: true, push: true, time: '07:30' } },
      quietHours: { start: '22:30', end: '06:30' },
    },
  });

export const InboxQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const NotificationSchema = z
  .object({
    id: z.string(),
    category: z.enum(NOTIFICATION_CATEGORIES),
    code: z.string(),
    title: z.string(),
    body: z.string(),
    link: z.string().nullable(),
    read: z.boolean(),
    readAt: z.date().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'Notification' });

export const InboxResponse = z
  .object({
    items: z.array(NotificationSchema),
    unreadCount: z.number(),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'NotificationInbox' });

export const UnreadResponse = z.object({ unreadCount: z.number() }).meta({ id: 'UnreadCount' });

// ---------- Dashboard ----------

export const DashboardSchema = z
  .object({
    date: z.string(),
    timezone: z.string(),
    workout: z
      .object({
        scheduled: z.boolean(),
        title: z.string().nullable(),
        estimatedMinutes: z.number().nullable(),
        exerciseCount: z.number(),
        completed: z.boolean(),
        inProgress: z.boolean(),
        planId: z.string(),
        nextWorkout: z
          .object({ date: z.string(), dayIndex: z.number(), title: z.string() })
          .nullable(),
      })
      .nullable()
      .describe('Null without an active plan'),
    nutrition: z
      .object({
        display: z.object({ showCalorieNumbers: z.boolean(), showWaterTarget: z.boolean() }),
        totals: z.record(z.string(), z.number().nullable()),
        kcalRange: z.object({ min: z.number(), max: z.number() }).nullable(),
        progress: z.record(z.string(), z.unknown()),
        entries: z.number(),
        plannedMeals: z.number(),
        plannedMealsLogged: z.number(),
      })
      .nullable()
      .describe('Null before onboarding; calorie numbers are null when hidden'),
    water: z.object({ ml: z.number(), targetMl: z.number().nullable() }).nullable(),
    steps: StepDaySchema.pick({ count: true, source: true }).nullable(),
    sleep: z.object({ hours: z.number(), quality: z.number().nullable() }).nullable(),
    streaks: StreaksSchema,
    unreadNotifications: z.number(),
    pendingCoachProposals: z.number().nullable().describe('Null when AI is off'),
    weeklyReport: z
      .object({
        weekStart: z.string(),
        weekEnd: z.string(),
        generatedAt: z.date(),
        headline: HeadlineSchema,
      })
      .nullable(),
  })
  .meta({ id: 'DashboardToday' });
