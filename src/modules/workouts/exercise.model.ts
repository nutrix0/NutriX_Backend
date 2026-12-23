import { Schema, model, type Model, type Types } from 'mongoose';
import {
  CONTRAINDICATION_TAGS,
  EXERCISE_EQUIPMENT,
  EXERCISE_LOCATIONS,
  IMPACT_LEVELS,
  MECHANICS,
  MOVEMENT_PATTERNS,
  MUSCLES,
  TRACKING_TYPES,
  type ContraindicationTag,
  type ExerciseEquipment,
  type ExerciseLocation,
  type Impact,
  type Mechanics,
  type MovementPattern,
  type Muscle,
  type TrackingType,
} from '../../engine/workout/vocab.js';
import { cmsMetaSchema, type CmsMeta } from '../cms/cms-meta.js';

export const EXERCISE_STATUSES = ['draft', 'published'] as const;
export type ExerciseStatus = (typeof EXERCISE_STATUSES)[number];

const text = new Schema({ en: { type: String, required: true }, hi: String }, { _id: false });

/** Exercise library (content, admin-managed). Soft-deleted, never hard-deleted. */
const exerciseSchema = new Schema(
  {
    slug: { type: String, required: true },
    name: { type: text, required: true },
    aliases: { type: [String], default: [] },
    primaryMuscles: { type: [{ type: String, enum: MUSCLES }], required: true },
    secondaryMuscles: { type: [{ type: String, enum: MUSCLES }], default: [] },
    movementPattern: { type: String, enum: MOVEMENT_PATTERNS, required: true },
    equipment: { type: [{ type: String, enum: EXERCISE_EQUIPMENT }], default: [] },
    location: { type: [{ type: String, enum: EXERCISE_LOCATIONS }], required: true },
    difficulty: { type: Number, min: 1, max: 5, required: true },
    impact: { type: String, enum: IMPACT_LEVELS, required: true },
    mechanics: { type: String, enum: MECHANICS, required: true },
    unilateral: { type: Boolean, required: true },
    trackingType: { type: String, enum: TRACKING_TYPES, required: true },
    contraindicationTags: { type: [{ type: String, enum: CONTRAINDICATION_TAGS }], default: [] },
    instructions: { type: [text], default: [] },
    cues: { type: [text], default: [] },
    commonMistakes: { type: [text], default: [] },
    media: {
      thumbnailUrl: String,
      imageUrls: { type: [String], default: [] },
      videoUrl: String,
      license: { type: String, required: true, default: 'none' },
      attribution: String,
    },
    regressionIds: { type: [Schema.Types.ObjectId], default: [] },
    progressionIds: { type: [Schema.Types.ObjectId], default: [] },
    alternativeIds: { type: [Schema.Types.ObjectId], default: [] },
    status: { type: String, enum: EXERCISE_STATUSES, required: true, default: 'draft' },
    reviewedBy: String,
    cms: { type: cmsMetaSchema, required: false },
    deletedAt: Date,
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'exercises', timestamps: true, minimize: false },
);

// Mirrored by migration 20261224000000-workouts.
exerciseSchema.index({ slug: 1 }, { unique: true, name: 'slug_unique' });
// location and equipment are both arrays, so they cannot share a compound index.
exerciseSchema.index({ status: 1, movementPattern: 1 }, { name: 'status_pattern' });
exerciseSchema.index({ primaryMuscles: 1 }, { name: 'primary_muscles' });
exerciseSchema.index({ contraindicationTags: 1 }, { name: 'contraindication_tags' });
exerciseSchema.index(
  { 'name.en': 'text', 'name.hi': 'text', aliases: 'text' },
  { name: 'exercise_text', default_language: 'none' },
);

interface Text {
  en: string;
  hi?: string;
}
export interface ExerciseDoc {
  _id: Types.ObjectId;
  slug: string;
  name: Text;
  aliases: string[];
  primaryMuscles: Muscle[];
  secondaryMuscles: Muscle[];
  movementPattern: MovementPattern;
  equipment: ExerciseEquipment[];
  location: ExerciseLocation[];
  difficulty: number;
  impact: Impact;
  mechanics: Mechanics;
  unilateral: boolean;
  trackingType: TrackingType;
  contraindicationTags: ContraindicationTag[];
  instructions: Text[];
  cues: Text[];
  commonMistakes: Text[];
  media: {
    thumbnailUrl?: string;
    imageUrls: string[];
    videoUrl?: string;
    license: string;
    attribution?: string;
  };
  regressionIds: Types.ObjectId[];
  progressionIds: Types.ObjectId[];
  alternativeIds: Types.ObjectId[];
  status: ExerciseStatus;
  reviewedBy?: string;
  cms?: CmsMeta;
  deletedAt?: Date;
  updatedAt: Date;
}
export type ExerciseModel = Model<ExerciseDoc>;
export const Exercise = model('Exercise', exerciseSchema) as unknown as ExerciseModel;
