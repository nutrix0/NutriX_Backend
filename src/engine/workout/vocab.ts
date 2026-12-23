/**
 * Workout vocabulary shared by the exercise library, the plan builder, validators and the API.
 */
import type { ConstraintTag } from '../vocab.js';

export const WORKOUT_LOCATIONS = ['gym', 'home', 'both'] as const;
export type WorkoutLocation = (typeof WORKOUT_LOCATIONS)[number];

/** Where an exercise can be done. */
export const EXERCISE_LOCATIONS = ['gym', 'home'] as const;
export type ExerciseLocation = (typeof EXERCISE_LOCATIONS)[number];

export const SESSION_MINUTES = [15, 20, 30, 45, 60, 75, 90] as const;

/** Equipment a user can tick in onboarding. `full_gym` implies everything. */
export const EQUIPMENT = [
  'none',
  'dumbbells',
  'barbell',
  'kettlebell',
  'resistance_bands',
  'pullup_bar',
  'bench',
  'yoga_mat',
  'skipping_rope',
  'treadmill',
  'stationary_bike',
  'full_gym',
] as const;
export type Equipment = (typeof EQUIPMENT)[number];

/**
 * Equipment an exercise needs. Gym-only machines are listed separately; a user has them
 * only with `full_gym` (or by training at a gym).
 */
export const EXERCISE_EQUIPMENT = [
  'dumbbells',
  'barbell',
  'kettlebell',
  'resistance_bands',
  'pullup_bar',
  'bench',
  'yoga_mat',
  'skipping_rope',
  'treadmill',
  'stationary_bike',
  'cable',
  'machine',
  'smith_machine',
  'ez_bar',
  'dip_bars',
  'step_box',
  'rower',
  'medicine_ball',
] as const;
export type ExerciseEquipment = (typeof EXERCISE_EQUIPMENT)[number];

/** Equipment found only in a gym. */
export const GYM_ONLY_EQUIPMENT: readonly ExerciseEquipment[] = [
  'cable',
  'machine',
  'smith_machine',
  'ez_bar',
  'dip_bars',
  'rower',
  'medicine_ball',
];

export const MUSCLES = [
  'chest',
  'front_delts',
  'side_delts',
  'rear_delts',
  'lats',
  'upper_back',
  'traps',
  'biceps',
  'triceps',
  'forearms',
  'abs',
  'obliques',
  'lower_back',
  'glutes',
  'quads',
  'hamstrings',
  'adductors',
  'calves',
  'hip_flexors',
  'cardio',
] as const;
export type Muscle = (typeof MUSCLES)[number];

/** Muscles a weekly volume target applies to ('cardio' is not a muscle group for sets). */
export const VOLUME_MUSCLES: readonly Muscle[] = MUSCLES.filter((m) => m !== 'cardio');

export const MOVEMENT_PATTERNS = [
  'squat',
  'hinge',
  'lunge',
  'push_h',
  'push_v',
  'pull_h',
  'pull_v',
  'carry',
  'core',
  'rotation',
  'isolation_upper',
  'isolation_lower',
  'cardio',
  'mobility',
] as const;
export type MovementPattern = (typeof MOVEMENT_PATTERNS)[number];

export const TRACKING_TYPES = ['weight_reps', 'reps', 'time', 'distance_time'] as const;
export type TrackingType = (typeof TRACKING_TYPES)[number];

export const IMPACT_LEVELS = ['low', 'medium', 'high'] as const;
export type Impact = (typeof IMPACT_LEVELS)[number];

export const MECHANICS = ['compound', 'isolation'] as const;
export type Mechanics = (typeof MECHANICS)[number];

/**
 * Tags an exercise carries when it conflicts with a screening constraint of the same name.
 * They are exactly the movement-restriction constraint tags.
 */
export const CONTRAINDICATION_TAGS = [
  'no_high_impact',
  'no_jumping',
  'no_deep_loaded_knee_flexion',
  'no_heavy_spinal_loading',
  'no_loaded_spinal_flexion',
  'no_overhead',
  'no_behind_neck',
  'no_neck_loading',
  'no_wrist_loading',
  'no_elbow_loading',
  'no_deep_loaded_hip_flexion',
  'no_ankle_loading',
  'no_valsalva_max',
  'fall_risk_caution',
  'pregnancy_safe_only',
  'asthma_caution',
] as const satisfies readonly ConstraintTag[];
export type ContraindicationTag = (typeof CONTRAINDICATION_TAGS)[number];

export const SET_TYPES = ['warmup', 'working', 'drop', 'failure'] as const;
export type SetType = (typeof SET_TYPES)[number];

export const PROGRESSION_SCHEMES = ['double_progression', 'linear', 'time', 'none'] as const;
export type ProgressionScheme = (typeof PROGRESSION_SCHEMES)[number];

export const SPLITS = ['full_body', 'upper_lower', 'ppl', 'home_circuit', 'mobility'] as const;
export type Split = (typeof SPLITS)[number];

export const PR_TYPES = [
  'max_weight',
  'e1rm',
  'max_reps',
  'max_volume_session',
  'best_time',
  'max_distance',
] as const;
export type PrType = (typeof PR_TYPES)[number];
