import { GenerationViewSchema } from '../../ai/generation/provenance.js';
import { z } from 'zod';
import { NUTRIENT_KEYS } from '../../engine/nutrition/nutrients.js';
import { PLANNER_NOTES } from '../../engine/nutrition/planner.js';
import { MEAL_PLAN_ISSUE_CODES } from '../../engine/nutrition/validator.js';
import {
  ALLERGENS,
  CUISINES,
  DIET_TYPES,
  FOOD_CATEGORIES,
  FOOD_FLAGS,
  FOOD_LOG_SOURCES,
  MEAL_SLOTS,
  RECIPE_TAGS,
} from '../../engine/nutrition/vocab.js';
import { LocalDate, ObjectIdString } from '../workouts/workout.schemas.js';
import { LOG_ITEM_KINDS } from './food-log.model.js';
import { RECIPE_ROLES } from './food.model.js';
import { MEAL_PLAN_SOURCES, MEAL_PLAN_STATUSES } from './meal-plan.model.js';

const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a ULID');
const Slot = z.enum(MEAL_SLOTS);

// ---------- Shared ----------

export const NutrientsSchema = z
  .object({
    kcal: z
      .number()
      .nullable()
      .describe('null when calorie numbers are hidden for this user (display.showCalorieNumbers)'),
    proteinG: z.number(),
    carbsG: z.number(),
    fatG: z.number(),
    fibreG: z.number(),
    sugarG: z.number(),
    sodiumMg: z.number(),
  })
  .meta({ id: 'Nutrients' });

export const DisplaySchema = z
  .object({
    showCalorieNumbers: z
      .boolean()
      .describe(
        'False when health screening asks to hide calorie numbers: show portions, not kcal',
      ),
    showWaterTarget: z
      .boolean()
      .describe('False when fluid intake should follow a doctor’s advice'),
  })
  .meta({ id: 'NutritionDisplay' });

const ServingSchema = z.object({
  key: z.string(),
  label: z.string(),
  grams: z.number(),
  default: z.boolean(),
});

const SafetyReasonSchema = z.object({
  kind: z.enum(['diet', 'allergen', 'not_jain', 'restriction', 'pregnancy', 'alcohol']),
  message: z.string(),
});

// ---------- Library ----------

export const FoodItemSummarySchema = z
  .object({
    id: z.string(),
    kind: z.enum(['food', 'recipe']),
    slug: z.string(),
    name: z.string(),
    category: z.enum(FOOD_CATEGORIES).nullable(),
    role: z.enum(RECIPE_ROLES).nullable(),
    dietType: z.enum(DIET_TYPES),
    jainFriendly: z.boolean(),
    allergens: z.array(z.enum(ALLERGENS)),
    serving: ServingSchema.describe('Default serving'),
    perServing: NutrientsSchema.describe('Nutrients of the default serving'),
    uncertaintyPct: z.number().describe('± percent on energy (estimates, cooking, portion size)'),
    quality: z.object({
      source: z.string().describe('USDA_SR, IFCT2017, label, estimated; recipes: computed'),
      grade: z.enum(['A', 'B', 'C']).nullable(),
    }),
    costTier: z.number().int().min(1).max(3),
  })
  .meta({ id: 'FoodItemSummary' });

export const FoodSearchItemSchema = FoodItemSummarySchema.extend({
  safeForUser: z.boolean().optional().describe('Absent before onboarding is complete'),
  reasons: z.array(SafetyReasonSchema).optional(),
}).meta({ id: 'FoodSearchItem' });

export const FoodSearchQuery = z.object({
  q: z.string().trim().max(60).optional(),
  kind: z.enum(['food', 'recipe']).optional(),
  slot: Slot.optional(),
  category: z.enum(FOOD_CATEGORIES).optional(),
  suitableOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().max(10).optional(),
});

export const FoodSearchResponse = z
  .object({
    items: z.array(FoodSearchItemSchema),
    total: z.number().int(),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'FoodSearchResult' });

export const FoodRefParams = z.object({ idOrSlug: z.string().min(1).max(80) });

export const FoodDetailSchema = FoodItemSummarySchema.extend({
  aliases: z.array(z.string()),
  flags: z.array(z.enum(FOOD_FLAGS)),
  servings: z.array(ServingSchema.extend({ nutrients: NutrientsSchema })),
  per100g: NutrientsSchema,
  reference: z.string().nullable().describe('Data source reference (foods)'),
  recipe: z
    .object({
      cuisines: z.array(z.enum(CUISINES)),
      mealSlots: z.array(Slot),
      tags: z.array(z.enum(RECIPE_TAGS)),
      prepMinutes: z.number().int(),
      yieldServings: z.number(),
      cookedYieldGrams: z.number(),
      ingredients: z.array(
        z.object({
          foodId: z.string(),
          slug: z.string().nullable(),
          name: z.string().nullable(),
          grams: z.number().describe('Raw grams for the whole recipe'),
          optional: z.boolean(),
        }),
      ),
      steps: z.array(z.string()),
    })
    .nullable(),
}).meta({ id: 'FoodDetail' });

export const UserFoodDetailSchema = FoodDetailSchema.extend({
  safeForUser: z.boolean().nullable().describe('null before onboarding is complete'),
  reasons: z.array(SafetyReasonSchema),
  display: DisplaySchema,
}).meta({ id: 'UserFoodDetail' });

// ---------- Meal plans ----------

const IssueSchema = z.object({
  code: z.enum(MEAL_PLAN_ISSUE_CODES),
  path: z.string(),
  message: z.string(),
});

const PlanItemSchema = z.object({
  index: z.number().int(),
  itemId: z.string(),
  kind: z.enum(['food', 'recipe']),
  slug: z.string().nullable(),
  name: z.string().nullable(),
  role: z.enum(RECIPE_ROLES).nullable(),
  servingKey: z.string(),
  servingLabel: z.string().nullable(),
  quantity: z.number().describe('Number of servings'),
  grams: z.number(),
  nutrients: NutrientsSchema,
});

const PlanDaySchema = z.object({
  localDate: z.string(),
  weekday: z.number().int().describe('0 = Sunday'),
  training: z.boolean(),
  totals: NutrientsSchema,
  delta: z.object({ kcal: z.number().nullable(), proteinG: z.number() }),
  meals: z.array(
    z.object({
      slot: Slot,
      name: z.string(),
      targetKcal: z.number().nullable(),
      totals: NutrientsSchema,
      items: z.array(PlanItemSchema),
    }),
  ),
});

const PlanTargetsSchema = z.object({
  kcal: z.number().nullable(),
  proteinG: z.number(),
  carbsG: z.number(),
  fatG: z.number(),
  fibreG: z.number(),
  waterMl: z.number().nullable(),
});

export const MealPlanSchema = z
  .object({
    id: z.string(),
    status: z.enum(MEAL_PLAN_STATUSES),
    source: z.enum(MEAL_PLAN_SOURCES),
    weekStart: z.string().describe('Monday, YYYY-MM-DD in your time zone'),
    weekEnd: z.string(),
    version: z.number().int(),
    etag: z.string().describe('Send as If-Match when changing the plan'),
    plannerVersion: z.string(),
    generation: GenerationViewSchema.nullable().describe(
      'How an AI generation job made this plan; null for plans built on first use or regenerated',
    ),
    stale: z
      .boolean()
      .describe('Your targets changed after this plan was built; regenerate to follow them'),
    display: DisplaySchema,
    targets: PlanTargetsSchema,
    days: z.array(PlanDaySchema),
    validation: z.object({
      valid: z.boolean(),
      errors: z.array(IssueSchema),
      warnings: z.array(IssueSchema),
    }),
    notes: z.array(
      z.object({
        code: z.enum(PLANNER_NOTES),
        localDate: z.string().nullable(),
        slot: Slot.nullable(),
        message: z.string(),
      }),
    ),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'MealPlan' });

export const MealPlanDaySchema = PlanDaySchema.extend({
  planId: z.string(),
  etag: z.string(),
  version: z.number().int(),
  display: DisplaySchema,
  targets: PlanTargetsSchema,
}).meta({ id: 'MealPlanDay' });

export const MealPlanListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  cursor: z.string().max(80).optional(),
});

export const MealPlanListResponse = z
  .object({
    items: z.array(
      z.object({
        id: z.string(),
        status: z.enum(MEAL_PLAN_STATUSES),
        source: z.enum(MEAL_PLAN_SOURCES),
        weekStart: z.string(),
        version: z.number().int(),
        createdAt: z.date(),
        updatedAt: z.date(),
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'MealPlanList' });

export const MealPlanIdParams = z.object({ id: ObjectIdString });
export const MealPlanDayParams = z.object({ id: ObjectIdString, date: LocalDate });
export const MealItemParams = z.object({
  id: ObjectIdString,
  date: LocalDate,
  slot: Slot,
  index: z.coerce.number().int().min(0).max(20),
});

export const MealAlternativesResponse = z
  .object({
    original: PlanItemSchema.omit({
      slug: true,
      name: true,
      servingLabel: true,
      role: true,
    }).nullable(),
    alternatives: z.array(
      PlanItemSchema.omit({ slug: true, name: true, servingLabel: true, role: true }).extend({
        item: FoodItemSummarySchema,
        kcalDeltaPct: z.number().nullable(),
        proteinDeltaG: z.number(),
      }),
    ),
  })
  .meta({ id: 'MealAlternatives' });

export const MealSwapRequest = z
  .object({ itemId: ObjectIdString.describe('One of the alternatives') })
  .strict()
  .meta({ id: 'MealSwapRequest' });

export const MealPortionRequest = z
  .object({
    quantity: z.number().positive().max(10).describe('Number of servings'),
    servingKey: z.string().min(1).max(40).optional(),
  })
  .strict()
  .meta({ id: 'MealPortionRequest' });

export const ShoppingListQuery = z.object({ from: LocalDate.optional(), to: LocalDate.optional() });

export const ShoppingListResponse = z
  .object({
    planId: z.string(),
    from: z.string().nullable(),
    to: z.string().nullable(),
    days: z.number().int(),
    groups: z.array(
      z.object({
        category: z.enum(FOOD_CATEGORIES),
        items: z.array(
          z.object({ foodId: z.string(), slug: z.string(), name: z.string(), grams: z.number() }),
        ),
      }),
    ),
  })
  .meta({ id: 'ShoppingList' });

// ---------- Logging ----------

const CustomNutrients = z
  .object(
    Object.fromEntries(
      NUTRIENT_KEYS.map((k) => [
        k,
        z
          .number()
          .min(0)
          .max(k === 'sodiumMg' ? 20_000 : 5000)
          .optional(),
      ]),
    ) as Record<(typeof NUTRIENT_KEYS)[number], z.ZodOptional<z.ZodNumber>>,
  )
  .strict();

export const FoodEntryInputSchema = z
  .object({
    clientId: Ulid,
    localDate: LocalDate.optional(),
    slot: Slot,
    kind: z.enum(LOG_ITEM_KINDS),
    itemId: ObjectIdString.optional().describe('Food or recipe id (not for custom)'),
    servingKey: z.string().min(1).max(40).optional().describe('Default serving if omitted'),
    quantity: z.number().positive().max(20),
    customName: z.string().trim().min(1).max(80).optional(),
    nutrients: CustomNutrients.optional().describe(
      'Quick add only, per 1 quantity. Library items are always recomputed by the server.',
    ),
    source: z.enum(FOOD_LOG_SOURCES),
    planId: ObjectIdString.optional(),
    loggedAt: z.coerce.date(),
    deleted: z.boolean().optional().describe('true = delete (tombstone)'),
    clientUpdatedAt: z.coerce.date(),
  })
  .strict();

export const WaterEntryInputSchema = z
  .object({
    clientId: Ulid,
    localDate: LocalDate.optional(),
    ml: z.number().int().min(1).max(5000),
    loggedAt: z.coerce.date(),
    deleted: z.boolean().optional(),
    clientUpdatedAt: z.coerce.date(),
  })
  .strict();

export const NutritionSyncRequest = z
  .object({
    foodEntries: z.array(FoodEntryInputSchema).max(100).default([]),
    waterEntries: z.array(WaterEntryInputSchema).max(100).default([]),
  })
  .strict()
  .refine((b) => b.foodEntries.length + b.waterEntries.length > 0, {
    error: 'send at least one entry',
  })
  .meta({
    id: 'NutritionSyncRequest',
    example: {
      foodEntries: [
        {
          clientId: '01JFZ3W8T6Q2V9X4K7M1N5P8RD',
          localDate: '2026-12-24',
          slot: 'breakfast',
          kind: 'recipe',
          itemId: '665f1c2e8a1b2c3d4e5f6a7b',
          servingKey: 'plate',
          quantity: 1,
          source: 'search',
          loggedAt: '2026-12-24T02:30:00.000Z',
          clientUpdatedAt: '2026-12-24T02:30:00.000Z',
        },
      ],
      waterEntries: [
        {
          clientId: '01JFZ3W8T6Q2V9X4K7M1N5P8RE',
          ml: 250,
          loggedAt: '2026-12-24T03:00:00.000Z',
          clientUpdatedAt: '2026-12-24T03:00:00.000Z',
        },
      ],
    },
  });

export const FoodEntrySchema = z
  .object({
    id: z.string(),
    clientId: z.string(),
    localDate: z.string(),
    slot: Slot,
    kind: z.enum(LOG_ITEM_KINDS),
    itemId: z.string().nullable(),
    slug: z.string().nullable(),
    name: z.string().nullable(),
    servingKey: z.string().nullable(),
    servingLabel: z.string().nullable(),
    quantity: z.number(),
    grams: z.number().nullable(),
    nutrients: NutrientsSchema.describe('Server-computed snapshot at log time'),
    uncertaintyPct: z.number(),
    source: z.enum(FOOD_LOG_SOURCES),
    planId: z.string().nullable(),
    loggedAt: z.date(),
    deleted: z.boolean(),
    updatedAt: z.date(),
  })
  .meta({ id: 'FoodLogEntry' });

const SyncStatus = z.enum(['created', 'updated', 'unchanged', 'stale', 'rejected']);
const FieldErrors = z.array(z.object({ path: z.string(), message: z.string() }));

export const NutritionSyncResponse = z
  .object({
    foodResults: z.array(
      z.object({
        clientId: z.string(),
        status: SyncStatus,
        id: z.string().nullable(),
        entry: FoodEntrySchema.nullable().describe(
          'The stored entry (server nutrients); null when rejected',
        ),
        errors: FieldErrors,
      }),
    ),
    waterResults: z.array(
      z.object({
        clientId: z.string(),
        status: SyncStatus,
        id: z.string().nullable(),
        errors: FieldErrors,
      }),
    ),
  })
  .meta({ id: 'NutritionSyncResult' });

const Progress = z.object({
  consumed: z.number(),
  target: z.number(),
  remaining: z.number(),
  pct: z.number(),
});

export const NutritionDayQuery = z.object({
  date: LocalDate.optional().describe('Default: today in your time zone'),
});

export const NutritionDaySchema = z
  .object({
    localDate: z.string(),
    display: DisplaySchema,
    totals: NutrientsSchema,
    uncertaintyPct: z.number().describe('Show as "≈ 1,840 kcal ± 9%"'),
    kcalRange: z.object({ min: z.number(), max: z.number() }).nullable(),
    progress: z.object({
      kcal: Progress.nullable(),
      proteinG: Progress,
      carbsG: Progress,
      fatG: Progress,
      fibreG: Progress,
    }),
    meals: z.array(
      z.object({
        slot: Slot,
        name: z.string(),
        entries: z.array(FoodEntrySchema),
        totals: NutrientsSchema,
      }),
    ),
    water: z.object({
      ml: z.number(),
      targetMl: z.number().nullable(),
      entries: z.array(
        z.object({ id: z.string(), clientId: z.string(), ml: z.number(), loggedAt: z.date() }),
      ),
    }),
    planned: z
      .object({
        planId: z.string(),
        meals: z.array(
          z.object({
            slot: Slot,
            name: z.string(),
            logged: z.boolean(),
            totals: NutrientsSchema,
            items: z.array(PlanItemSchema.omit({ slug: true, role: true })),
          }),
        ),
      })
      .nullable(),
  })
  .meta({ id: 'NutritionDay' });

export const LogPlannedMealRequest = z
  .object({
    clientId: Ulid.describe('One ULID for the meal; item ids are derived from it'),
    planId: ObjectIdString.optional(),
    localDate: LocalDate,
    slot: Slot,
    loggedAt: z.coerce.date().optional(),
  })
  .strict()
  .meta({ id: 'LogPlannedMealRequest' });

export const RecentFoodsResponse = z
  .object({
    items: z.array(
      FoodItemSummarySchema.extend({
        timesLogged: z.number().int(),
        lastLoggedAt: z.date(),
        lastServingKey: z.string().nullable(),
        lastQuantity: z.number(),
      }),
    ),
  })
  .meta({ id: 'RecentFoods' });

export const NutritionHistoryQuery = z.object({ from: LocalDate, to: LocalDate });

export const NutritionHistoryResponse = z
  .object({
    from: z.string(),
    to: z.string(),
    display: DisplaySchema,
    targets: z
      .object({ kcal: z.number().nullable(), proteinG: z.number(), waterMl: z.number().nullable() })
      .nullable(),
    days: z.array(
      z.object({
        localDate: z.string(),
        entries: z.number().int(),
        totals: NutrientsSchema,
        uncertaintyPct: z.number(),
        waterMl: z.number(),
      }),
    ),
  })
  .meta({ id: 'NutritionHistory' });

export const EntryIdParams = z.object({ id: ObjectIdString });
