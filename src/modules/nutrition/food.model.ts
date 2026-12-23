import { Schema, model, type Model, type Types } from 'mongoose';
import { NUTRIENT_KEYS, type Nutrients } from '../../engine/nutrition/nutrients.js';
import {
  ALLERGENS,
  CUISINES,
  DIET_TYPES,
  FOOD_CATEGORIES,
  FOOD_FLAGS,
  MEAL_SLOTS,
  NUTRIENT_SOURCES,
  QUALITY_GRADES,
  RECIPE_TAGS,
  type Allergen,
  type Cuisine,
  type DietType,
  type FoodCategory,
  type FoodFlag,
  type MealSlot,
  type NutrientSource,
  type QualityGrade,
  type RecipeTag,
} from '../../engine/nutrition/vocab.js';
import { cmsMetaSchema, type CmsMeta } from '../cms/cms-meta.js';

export const CONTENT_STATUSES = ['draft', 'published'] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];
export const RECIPE_ROLES = ['main', 'staple', 'side', 'snack', 'drink', 'complete'] as const;
export type RecipeRole = (typeof RECIPE_ROLES)[number];

const text = new Schema({ en: { type: String, required: true }, hi: String }, { _id: false });
const nutrients = new Schema(
  Object.fromEntries(NUTRIENT_KEYS.map((k) => [k, { type: Number, required: true, min: 0 }])),
  { _id: false },
);
const serving = new Schema(
  {
    key: { type: String, required: true },
    label: { type: text, required: true },
    grams: { type: Number, required: true },
    default: Boolean,
  },
  { _id: false },
);

/** Shared by foods and recipes: what search, logging and plans need. */
const itemFields = {
  slug: { type: String, required: true },
  name: { type: text, required: true },
  aliases: { type: [String], default: [] },
  dietType: { type: String, enum: DIET_TYPES, required: true },
  jainFriendly: { type: Boolean, required: true },
  allergens: { type: [{ type: String, enum: ALLERGENS }], default: [] },
  flags: { type: [{ type: String, enum: FOOD_FLAGS }], default: [] },
  per100g: { type: nutrients, required: true },
  servings: { type: [serving], required: true },
  uncertaintyPct: { type: Number, required: true, min: 0, max: 100 },
  costTier: { type: Number, enum: [1, 2, 3], required: true },
  status: { type: String, enum: CONTENT_STATUSES, required: true, default: 'draft' },
  reviewedBy: String,
  cms: { type: cmsMetaSchema, required: false },
  deletedAt: Date,
  schemaVersion: { type: Number, required: true, default: 1 },
};

/** Atomic foods (ingredients and ready-to-eat items). Content: soft-deleted, never hard-deleted. */
const foodSchema = new Schema(
  {
    ...itemFields,
    category: { type: String, enum: FOOD_CATEGORIES, required: true },
    quality: {
      source: { type: String, enum: NUTRIENT_SOURCES, required: true },
      grade: { type: String, enum: QUALITY_GRADES, required: true },
      reference: String,
      note: String,
    },
  },
  { collection: 'foods', timestamps: true, minimize: false },
);
// Mirrored by migration 20261226000000-nutrition.
foodSchema.index({ slug: 1 }, { unique: true, name: 'slug_unique' });
foodSchema.index({ status: 1, dietType: 1, category: 1 }, { name: 'status_diet_category' });
foodSchema.index({ allergens: 1 }, { name: 'allergens' });
foodSchema.index(
  { 'name.en': 'text', 'name.hi': 'text', aliases: 'text' },
  { name: 'food_text', default_language: 'none' },
);

/** Indian dishes: ingredients + method. Nutrition is computed from ingredients on import. */
const recipeSchema = new Schema(
  {
    ...itemFields,
    cuisines: { type: [{ type: String, enum: CUISINES }], default: [] },
    mealSlots: { type: [{ type: String, enum: MEAL_SLOTS }], required: true },
    tags: { type: [{ type: String, enum: RECIPE_TAGS }], default: [] },
    role: { type: String, enum: RECIPE_ROLES, required: true },
    ingredients: {
      type: [
        new Schema(
          {
            foodId: { type: Schema.Types.ObjectId, required: true },
            grams: { type: Number, required: true },
            optional: Boolean,
          },
          { _id: false },
        ),
      ],
      required: true,
    },
    cookedYieldGrams: { type: Number, required: true },
    yieldServings: { type: Number, required: true },
    prepMinutes: { type: Number, required: true },
    steps: { type: [text], default: [] },
  },
  { collection: 'recipes', timestamps: true, minimize: false },
);
recipeSchema.index({ slug: 1 }, { unique: true, name: 'slug_unique' });
recipeSchema.index({ status: 1, dietType: 1, role: 1 }, { name: 'status_diet_role' });
recipeSchema.index({ mealSlots: 1 }, { name: 'meal_slots' });
recipeSchema.index({ allergens: 1 }, { name: 'allergens' });
recipeSchema.index(
  { 'name.en': 'text', 'name.hi': 'text', aliases: 'text' },
  { name: 'recipe_text', default_language: 'none' },
);

interface Text {
  en: string;
  hi?: string;
}
interface ItemDoc {
  _id: Types.ObjectId;
  slug: string;
  name: Text;
  aliases: string[];
  dietType: DietType;
  jainFriendly: boolean;
  allergens: Allergen[];
  flags: FoodFlag[];
  per100g: Nutrients;
  servings: { key: string; label: Text; grams: number; default?: boolean }[];
  uncertaintyPct: number;
  costTier: 1 | 2 | 3;
  status: ContentStatus;
  reviewedBy?: string;
  cms?: CmsMeta;
  deletedAt?: Date;
  updatedAt: Date;
}
export interface FoodDoc extends ItemDoc {
  category: FoodCategory;
  quality: { source: NutrientSource; grade: QualityGrade; reference?: string; note?: string };
}
export interface RecipeDoc extends ItemDoc {
  cuisines: Cuisine[];
  mealSlots: MealSlot[];
  tags: RecipeTag[];
  role: RecipeRole;
  ingredients: { foodId: Types.ObjectId; grams: number; optional?: boolean }[];
  cookedYieldGrams: number;
  yieldServings: number;
  prepMinutes: number;
  steps: Text[];
}
export type FoodModel = Model<FoodDoc>;
export type RecipeModel = Model<RecipeDoc>;
export const Food = model('Food', foodSchema) as unknown as FoodModel;
export const Recipe = model('Recipe', recipeSchema) as unknown as RecipeModel;
export { nutrients as nutrientsSchema, text as textSchema };
