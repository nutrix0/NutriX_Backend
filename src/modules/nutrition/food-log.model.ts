import { Schema, model, type Model, type Types } from 'mongoose';
import type { Nutrients } from '../../engine/nutrition/nutrients.js';
import {
  FOOD_LOG_SOURCES,
  MEAL_SLOTS,
  type FoodLogSource,
  type MealSlot,
} from '../../engine/nutrition/vocab.js';
import { nutrientsSchema } from './food.model.js';

export const LOG_ITEM_KINDS = ['food', 'recipe', 'custom'] as const;
export type LogItemKind = (typeof LOG_ITEM_KINDS)[number];

/**
 * One thing eaten. Created offline on the device; `clientId` (ULID) makes sync idempotent and
 * `deleted` is a tombstone so an offline delete syncs too. Nutrients are a snapshot at log time:
 * later content corrections don't rewrite history.
 */
const entrySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: String, required: true },
    localDate: { type: String, required: true },
    slot: { type: String, enum: MEAL_SLOTS, required: true },
    kind: { type: String, enum: LOG_ITEM_KINDS, required: true },
    itemId: Schema.Types.ObjectId,
    customName: String,
    servingKey: String,
    quantity: { type: Number, required: true },
    grams: Number,
    nutrients: { type: nutrientsSchema, required: true },
    uncertaintyPct: { type: Number, required: true },
    source: { type: String, enum: FOOD_LOG_SOURCES, required: true },
    planId: Schema.Types.ObjectId,
    loggedAt: { type: Date, required: true },
    deleted: { type: Boolean, required: true, default: false },
    clientUpdatedAt: { type: Date, required: true },
    payloadHash: { type: String, required: true },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'food_log_entries', timestamps: true, minimize: false },
);
// Mirrored by migration 20261226000000-nutrition.
entrySchema.index({ userId: 1, clientId: 1 }, { unique: true, name: 'user_client_id' });
entrySchema.index({ userId: 1, localDate: -1 }, { name: 'user_local_date' });
entrySchema.index({ userId: 1, itemId: 1, loggedAt: -1 }, { name: 'user_item_recent' });

export interface FoodLogEntryDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  clientId: string;
  localDate: string;
  slot: MealSlot;
  kind: LogItemKind;
  itemId?: Types.ObjectId;
  customName?: string;
  servingKey?: string;
  quantity: number;
  grams?: number;
  nutrients: Nutrients;
  uncertaintyPct: number;
  source: FoodLogSource;
  planId?: Types.ObjectId;
  loggedAt: Date;
  deleted: boolean;
  clientUpdatedAt: Date;
  payloadHash: string;
  createdAt: Date;
  updatedAt: Date;
}
export type FoodLogEntryModel = Model<FoodLogEntryDoc>;
export const FoodLogEntry = model('FoodLogEntry', entrySchema) as unknown as FoodLogEntryModel;

/** A glass of water (or any amount). Same offline rules as food entries. */
const waterSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: String, required: true },
    localDate: { type: String, required: true },
    ml: { type: Number, required: true, min: 1, max: 5000 },
    loggedAt: { type: Date, required: true },
    deleted: { type: Boolean, required: true, default: false },
    clientUpdatedAt: { type: Date, required: true },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'water_entries', timestamps: true, minimize: false },
);
waterSchema.index({ userId: 1, clientId: 1 }, { unique: true, name: 'user_client_id' });
waterSchema.index({ userId: 1, localDate: -1 }, { name: 'user_local_date' });

export interface WaterEntryDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  clientId: string;
  localDate: string;
  ml: number;
  loggedAt: Date;
  deleted: boolean;
  clientUpdatedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export type WaterEntryModel = Model<WaterEntryDoc>;
export const WaterEntry = model('WaterEntry', waterSchema) as unknown as WaterEntryModel;
