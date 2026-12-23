import { generationFields, type PlanGeneration } from '../../ai/generation/provenance.js';
import { Schema, model, type Model, type Types } from 'mongoose';
import type { Nutrients } from '../../engine/nutrition/nutrients.js';
import type { PlannerNote } from '../../engine/nutrition/planner.js';
import { MEAL_SLOTS, type MealSlot } from '../../engine/nutrition/vocab.js';
import { nutrientsSchema } from './food.model.js';

export const MEAL_PLAN_STATUSES = ['active', 'archived'] as const;
export type MealPlanStatus = (typeof MEAL_PLAN_STATUSES)[number];
export const MEAL_PLAN_SOURCES = ['template', 'template_adjusted', 'ai', 'ai_adjusted'] as const;
export type MealPlanSource = (typeof MEAL_PLAN_SOURCES)[number];

const itemSchema = new Schema(
  {
    itemId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, enum: ['food', 'recipe'], required: true },
    servingKey: { type: String, required: true },
    quantity: { type: Number, required: true },
    grams: { type: Number, required: true },
    nutrients: { type: nutrientsSchema, required: true },
  },
  { _id: false },
);
const mealSchema = new Schema(
  {
    slot: { type: String, enum: MEAL_SLOTS, required: true },
    targetKcal: { type: Number, required: true },
    items: { type: [itemSchema], default: [] },
    totals: { type: nutrientsSchema, required: true },
  },
  { _id: false },
);
const daySchema = new Schema(
  {
    localDate: { type: String, required: true },
    weekday: { type: Number, required: true },
    training: { type: Boolean, required: true },
    meals: { type: [mealSchema], default: [] },
    totals: { type: nutrientsSchema, required: true },
    delta: { kcal: { type: Number, required: true }, proteinG: { type: Number, required: true } },
  },
  { _id: false },
);

/**
 * One week of meals. A new week (or regeneration) archives the previous active plan; edits (swaps,
 * portions) bump `version` and are guarded by If-Match like workout plans.
 */
const mealPlanSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: MEAL_PLAN_STATUSES, required: true },
    source: { type: String, enum: MEAL_PLAN_SOURCES, required: true },
    weekStart: { type: String, required: true },
    days: { type: [daySchema], required: true },
    targets: {
      kcal: { type: Number, required: true },
      proteinG: { type: Number, required: true },
      carbsG: { type: Number, required: true },
      fatG: { type: Number, required: true },
      fibreG: { type: Number, required: true },
    },
    targetsComputedAt: Date,
    notes: { type: [Schema.Types.Mixed], default: [] },
    plannerVersion: { type: String, required: true },
    /** How the plan was made: set for AI generation jobs (AI or their template fallback). */
    generation: {
      type: new Schema({ ...generationFields, validatorVersion: String }, { _id: false }),
      default: undefined,
    },
    version: { type: Number, required: true, default: 1 },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'meal_plans', timestamps: true, minimize: false },
);
// Mirrored by migration 20261226000000-nutrition.
mealPlanSchema.index({ userId: 1, status: 1, weekStart: -1 }, { name: 'user_status_week' });
mealPlanSchema.index(
  { userId: 1 },
  { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_per_user' },
);

export interface MealPlanItemDoc {
  itemId: Types.ObjectId;
  kind: 'food' | 'recipe';
  servingKey: string;
  quantity: number;
  grams: number;
  nutrients: Nutrients;
}
export interface MealPlanDayDoc {
  localDate: string;
  weekday: number;
  training: boolean;
  meals: { slot: MealSlot; targetKcal: number; items: MealPlanItemDoc[]; totals: Nutrients }[];
  totals: Nutrients;
  delta: { kcal: number; proteinG: number };
}
export interface MealPlanDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  status: MealPlanStatus;
  source: MealPlanSource;
  weekStart: string;
  days: MealPlanDayDoc[];
  targets: { kcal: number; proteinG: number; carbsG: number; fatG: number; fibreG: number };
  targetsComputedAt?: Date;
  notes: PlannerNote[];
  plannerVersion: string;
  generation?: PlanGeneration;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export type MealPlanModel = Model<MealPlanDoc>;
export const MealPlan = model('MealPlan', mealPlanSchema) as unknown as MealPlanModel;
