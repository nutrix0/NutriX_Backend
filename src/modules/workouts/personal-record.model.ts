import { Schema, model, type Model, type Types } from 'mongoose';
import { PR_TYPES, type PrType } from '../../engine/workout/vocab.js';

/**
 * Personal-record timeline: one row each time a value beat the previous best. Derived from
 * workout sessions and recomputed per exercise when sessions change.
 */
const prSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    exerciseId: { type: Schema.Types.ObjectId, required: true },
    type: { type: String, enum: PR_TYPES, required: true },
    value: { type: Number, required: true },
    unit: { type: String, enum: ['kg', 'reps', 'sec', 'm'], required: true },
    sessionId: { type: Schema.Types.ObjectId, required: true },
    achievedAt: { type: Date, required: true },
    baseline: { type: Boolean, required: true },
  },
  { collection: 'personal_records', timestamps: { createdAt: true, updatedAt: false } },
);

// Mirrored by migration 20261224000000-workouts.
prSchema.index(
  { userId: 1, exerciseId: 1, type: 1, achievedAt: -1 },
  { name: 'user_exercise_type_achieved' },
);

export interface PersonalRecordDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  exerciseId: Types.ObjectId;
  type: PrType;
  value: number;
  unit: 'kg' | 'reps' | 'sec' | 'm';
  sessionId: Types.ObjectId;
  achievedAt: Date;
  baseline: boolean;
  createdAt: Date;
}
export type PersonalRecordModel = Model<PersonalRecordDoc>;
export const PersonalRecord = model('PersonalRecord', prSchema) as unknown as PersonalRecordModel;
