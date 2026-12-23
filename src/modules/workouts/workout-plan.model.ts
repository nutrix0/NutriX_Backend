import { generationFields, type PlanGeneration } from '../../ai/generation/provenance.js';
import { Schema, model, type Model, type Types } from 'mongoose';
import { GOALS, type Goal } from '../../engine/vocab.js';
import {
  DAY_FOCUSES,
  type PlanDay,
  type PlanScheduleEntry,
  type Text,
} from '../../engine/workout/plan.js';
import { PROGRESSION_SCHEMES, SPLITS, type Split } from '../../engine/workout/vocab.js';

export const PLAN_STATUSES = ['draft', 'active', 'archived'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export const PLAN_SOURCES = ['template', 'custom', 'ai', 'ai_adjusted'] as const;
export type PlanSource = (typeof PLAN_SOURCES)[number];

const text = new Schema({ en: { type: String, required: true }, hi: String }, { _id: false });

const itemSchema = new Schema(
  {
    itemId: { type: String, required: true },
    exerciseId: { type: Schema.Types.ObjectId, required: true },
    order: { type: Number, required: true },
    supersetGroup: String,
    sets: { type: Number, required: true, min: 1, max: 10 },
    repRange: { type: [Number], default: undefined },
    durationSecRange: { type: [Number], default: undefined },
    targetRpe: Number,
    restSec: { type: Number, required: true },
    startingLoadKg: Number,
    notes: text,
    progression: {
      scheme: { type: String, enum: PROGRESSION_SCHEMES, required: true },
      incrementKg: Number,
    },
  },
  { _id: false },
);

const daySchema = new Schema(
  {
    dayIndex: { type: Number, required: true },
    title: { type: text, required: true },
    focus: { type: String, enum: DAY_FOCUSES, required: true },
    focusMuscles: { type: [String], default: [] },
    estimatedMinutes: { type: Number, required: true },
    items: { type: [itemSchema], default: [] },
  },
  { _id: false },
);

/** A user's workout plan. One active plan per user (partial unique index). */
const planSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: PLAN_STATUSES, required: true },
    source: { type: String, enum: PLAN_SOURCES, required: true },
    name: { type: text, required: true },
    goal: { type: String, enum: GOALS, required: true },
    split: { type: String, enum: [...SPLITS, 'custom'], required: true },
    /** Local date (user's time zone) the plan starts; week 1 is a ramp-in. */
    startLocalDate: { type: String, required: true },
    weeks: { type: Number, required: true, min: 1, max: 52 },
    parentPlanId: Schema.Types.ObjectId,
    schedule: {
      type: [new Schema({ weekday: Number, dayIndex: Number }, { _id: false })],
      default: [],
    },
    days: { type: [daySchema], default: [] },
    generation: {
      builderVersion: String,
      validatorVersion: String,
      notes: { type: [String], default: undefined },
      // Set by AI generation jobs (see ai/generation/provenance.ts).
      ...generationFields,
    },
    /** Bumped on every edit; the ETag. */
    version: { type: Number, required: true, default: 1 },
    activatedAt: Date,
    archivedAt: Date,
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'workout_plans', timestamps: true, minimize: false },
);

// Mirrored by migration 20261224000000-workouts.
planSchema.index({ userId: 1, status: 1, updatedAt: -1 }, { name: 'user_status' });
planSchema.index(
  { userId: 1 },
  { name: 'one_active_per_user', unique: true, partialFilterExpression: { status: 'active' } },
);

export interface WorkoutPlanDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  status: PlanStatus;
  source: PlanSource;
  name: Text;
  goal: Goal;
  split: Split | 'custom';
  startLocalDate: string;
  weeks: number;
  parentPlanId?: Types.ObjectId;
  schedule: PlanScheduleEntry[];
  days: (Omit<PlanDay, 'items'> & {
    items: (Omit<PlanDay['items'][number], 'exerciseId'> & { exerciseId: Types.ObjectId })[];
  })[];
  generation?: {
    builderVersion?: string;
    validatorVersion?: string;
    notes?: string[];
  } & Partial<PlanGeneration>;
  version: number;
  activatedAt?: Date;
  archivedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
export type WorkoutPlanModel = Model<WorkoutPlanDoc>;
export const WorkoutPlan = model('WorkoutPlan', planSchema) as unknown as WorkoutPlanModel;
