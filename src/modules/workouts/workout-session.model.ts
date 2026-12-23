import { Schema, model, type Model, type Types } from 'mongoose';
import type { SessionTotals } from '../../engine/workout/session.js';
import { SET_TYPES, type SetType } from '../../engine/workout/vocab.js';

export const SESSION_STATUSES = ['in_progress', 'completed', 'abandoned'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

const setSchema = new Schema(
  {
    clientSetId: { type: String, required: true },
    setType: { type: String, enum: SET_TYPES, required: true },
    weightKg: Number,
    reps: Number,
    durationSec: Number,
    distanceM: Number,
    rpe: Number,
    completedAt: Date,
  },
  { _id: false },
);

/** A logged workout. Created offline on the device; `clientId` (ULID) makes sync idempotent. */
const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: String, required: true },
    planId: Schema.Types.ObjectId,
    dayIndex: Number,
    localDate: { type: String, required: true },
    startedAt: { type: Date, required: true },
    endedAt: Date,
    status: { type: String, enum: SESSION_STATUSES, required: true },
    exercises: {
      type: [
        new Schema(
          {
            exerciseId: { type: Schema.Types.ObjectId, required: true },
            order: { type: Number, required: true },
            itemId: String,
            sets: { type: [setSchema], default: [] },
            notes: String,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    totals: {
      volumeKg: { type: Number, required: true },
      setCount: { type: Number, required: true },
      durationMin: { type: Number, required: true },
      muscleSets: { type: Schema.Types.Mixed, default: {} },
    },
    perceivedEffort: Number,
    mood: Number,
    notes: String,
    /** Device clock when the client last changed it; later writes win. */
    clientUpdatedAt: { type: Date, required: true },
    payloadHash: { type: String, required: true },
    syncedAt: { type: Date, required: true },
    schemaVersion: { type: Number, required: true, default: 1 },
  },
  { collection: 'workout_sessions', timestamps: true, minimize: false },
);

// Mirrored by migration 20261224000000-workouts.
sessionSchema.index({ userId: 1, clientId: 1 }, { unique: true, name: 'user_client_id' });
sessionSchema.index({ userId: 1, localDate: -1 }, { name: 'user_local_date' });
sessionSchema.index(
  { userId: 1, 'exercises.exerciseId': 1, startedAt: -1 },
  { name: 'user_exercise_started' },
);

export interface LoggedSetDoc {
  clientSetId: string;
  setType: SetType;
  weightKg?: number;
  reps?: number;
  durationSec?: number;
  distanceM?: number;
  rpe?: number;
  completedAt?: Date;
}
export interface WorkoutSessionDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  clientId: string;
  planId?: Types.ObjectId;
  dayIndex?: number;
  localDate: string;
  startedAt: Date;
  endedAt?: Date;
  status: SessionStatus;
  exercises: {
    exerciseId: Types.ObjectId;
    order: number;
    itemId?: string;
    sets: LoggedSetDoc[];
    notes?: string;
  }[];
  totals: SessionTotals;
  perceivedEffort?: number;
  mood?: number;
  notes?: string;
  clientUpdatedAt: Date;
  payloadHash: string;
  syncedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export type WorkoutSessionModel = Model<WorkoutSessionDoc>;
export const WorkoutSession = model(
  'WorkoutSession',
  sessionSchema,
) as unknown as WorkoutSessionModel;
