/**
 * Shared vocabulary for the fitness engine. The API's request schemas are built from these
 * lists, so the engine and the API can't drift apart.
 */

export const SEXES = ['male', 'female', 'unspecified'] as const;
export type Sex = (typeof SEXES)[number];

export const GOALS = [
  'weight_loss',
  'fat_loss',
  'muscle_gain',
  'weight_gain',
  'strength',
  'general_fitness',
  'endurance',
  'mobility',
] as const;
export type Goal = (typeof GOALS)[number];

export const LOSS_GOALS: readonly Goal[] = ['weight_loss', 'fat_loss'];

export const EXPERIENCE_LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export type Experience = (typeof EXPERIENCE_LEVELS)[number];

export const ACTIVITY_LEVELS = ['sedentary', 'light', 'moderate', 'active', 'very_active'] as const;
export type ActivityLevel = (typeof ACTIVITY_LEVELS)[number];

export const RISK_LEVELS = ['unassessed', 'low', 'moderate', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** PAR-Q+-style readiness question ids (question texts live with the questionnaire). */
export const READINESS_IDS = [
  'heart_condition',
  'chest_pain',
  'dizziness',
  'other_chronic_condition',
  'chronic_medication',
  'bone_joint_problem',
  'medically_supervised_only',
] as const;
export type ReadinessId = (typeof READINESS_IDS)[number];

export const CONDITIONS = [
  'type1_diabetes',
  'type2_diabetes',
  'prediabetes',
  'hypertension',
  'heart_disease',
  'thyroid_hypo',
  'thyroid_hyper',
  'pcos',
  'asthma',
  'kidney_disease',
  'liver_disease',
  'high_cholesterol',
  'anemia',
  'arthritis',
  'osteoporosis',
  'epilepsy',
  'eating_disorder_history',
  'depression_anxiety',
  'cancer_current_or_recent',
  'other',
] as const;
export type Condition = (typeof CONDITIONS)[number];

export const MEDICATION_CATEGORIES = [
  'insulin',
  'oral_diabetes',
  'blood_pressure',
  'blood_thinner',
  'thyroid',
  'statin',
  'steroid',
  'antidepressant',
  'other',
] as const;
export type MedicationCategory = (typeof MEDICATION_CATEGORIES)[number];

export const INJURY_AREAS = [
  'lower_back',
  'upper_back',
  'neck',
  'shoulder',
  'elbow',
  'wrist',
  'hip',
  'knee',
  'ankle',
  'other',
] as const;
export type InjuryArea = (typeof INJURY_AREAS)[number];

export const PREGNANCY_STATUS = [
  'not_applicable',
  'pregnant',
  'postpartum_under_6m',
  'trying',
  'none',
] as const;
export type PregnancyStatus = (typeof PREGNANCY_STATUS)[number];

/**
 * Constraint tags produced by safety screening. Exercises (Phase 4) carry matching
 * contraindication tags; plan builders and validators read the rest.
 */
export const CONSTRAINT_TAGS = [
  // Intensity and energy
  'intensity_low_only',
  'intensity_moderate_max',
  'mild_deficit_only',
  'no_deficit',
  'hide_calorie_numbers',
  'no_fasting',
  'hypoglycaemia_caution',
  'protein_rda_only',
  'fluid_guidance_from_doctor',
  'heart_rate_targets_unreliable',
  // Programme restrictions
  'pregnancy_safe_only',
  'no_ai_training_plan',
  'no_valsalva_max',
  'fall_risk_caution',
  'asthma_caution',
  // Movement restrictions (matched against exercise contraindication tags)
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
] as const;
export type ConstraintTag = (typeof CONSTRAINT_TAGS)[number];

export const REFERRALS = ['doctor', 'obstetrician', 'mental_health'] as const;
export type Referral = (typeof REFERRALS)[number];
