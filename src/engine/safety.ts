import type {
  Condition,
  ConstraintTag,
  InjuryArea,
  MedicationCategory,
  PregnancyStatus,
  ReadinessId,
  Referral,
  RiskLevel,
} from './vocab.js';

/**
 * Deterministic health screening. Every rule lives in `SAFETY_RULES` so a clinician can
 * review one table (docs/safety-rules.md is generated from it). Bump the version whenever a
 * rule changes; stored assessments with an older version are re-assessed on next read.
 */
export const SAFETY_VERSION = '1.0.0';

export interface SafetyAnswers {
  readiness: Record<ReadinessId, boolean>;
  conditions: readonly Condition[];
  medications: readonly MedicationCategory[];
  injuries: readonly { area: InjuryArea; current: boolean }[];
  pregnancy: PregnancyStatus;
  /** The user attests that a doctor has cleared them for exercise. */
  doctorClearance?: boolean | undefined;
}

export type AssessedRisk = Exclude<RiskLevel, 'unassessed'>;

export interface SafetyRule {
  id: string;
  /** For clinicians reviewing the table. */
  description: string;
  risk: AssessedRisk;
  tags: readonly ConstraintTag[];
  /** Needs a doctor's clearance; until the user attests it, `tagsUntilCleared` also apply. */
  clearance?: boolean;
  tagsUntilCleared?: readonly ConstraintTag[];
  referral?: Referral;
  applies: (a: SafetyAnswers) => boolean;
}

export interface SafetyAssessment {
  riskLevel: AssessedRisk;
  requiresClearance: boolean;
  constraintTags: ConstraintTag[];
  referrals: Referral[];
  /** Ids of the rules that matched (sensitive: store encrypted). */
  ruleIds: string[];
  assessorVersion: string;
}

const has = (a: SafetyAnswers, c: Condition) => a.conditions.includes(c);
const takes = (a: SafetyAnswers, m: MedicationCategory) => a.medications.includes(m);
const currentInjury = (a: SafetyAnswers, area: InjuryArea) =>
  a.injuries.some((i) => i.area === area && i.current);

/** Cardiac-type rules: low intensity until cleared, then moderate at most; mild deficit only. */
const cardiac = {
  risk: 'high',
  tags: ['intensity_moderate_max', 'mild_deficit_only'],
  clearance: true,
  tagsUntilCleared: ['intensity_low_only'],
  referral: 'doctor',
} as const;

const INJURY_TAGS: Record<InjuryArea, readonly ConstraintTag[]> = {
  knee: ['no_jumping', 'no_deep_loaded_knee_flexion', 'no_high_impact'],
  ankle: ['no_jumping', 'no_ankle_loading', 'no_high_impact'],
  hip: ['no_deep_loaded_hip_flexion', 'no_high_impact'],
  lower_back: ['no_heavy_spinal_loading', 'no_loaded_spinal_flexion'],
  upper_back: ['no_heavy_spinal_loading'],
  neck: ['no_neck_loading', 'no_behind_neck'],
  shoulder: ['no_overhead', 'no_behind_neck'],
  elbow: ['no_elbow_loading'],
  wrist: ['no_wrist_loading'],
  other: [],
};

const injuryRules: SafetyRule[] = (Object.keys(INJURY_TAGS) as InjuryArea[]).map((area) => ({
  id: `injury_${area}_current`,
  description: `Current ${area.replace('_', ' ')} injury or pain: remove contraindicated movements.`,
  risk: 'moderate',
  tags: INJURY_TAGS[area],
  applies: (a) => currentInjury(a, area),
}));

export const SAFETY_RULES: readonly SafetyRule[] = [
  {
    id: 'readiness_heart_condition',
    description: 'PAR-Q+: told by a doctor they have a heart condition or high blood pressure.',
    ...cardiac,
    applies: (a) => a.readiness.heart_condition,
  },
  {
    id: 'readiness_chest_pain',
    description: 'PAR-Q+: chest pain at rest, in daily activity or on exertion.',
    ...cardiac,
    applies: (a) => a.readiness.chest_pain,
  },
  {
    id: 'readiness_dizziness',
    description: 'PAR-Q+: lost balance from dizziness or lost consciousness in the last 12 months.',
    ...cardiac,
    tags: [...cardiac.tags, 'fall_risk_caution'],
    applies: (a) => a.readiness.dizziness,
  },
  {
    id: 'readiness_supervised_only',
    description: 'PAR-Q+: told to do only medically supervised activity.',
    ...cardiac,
    applies: (a) => a.readiness.medically_supervised_only,
  },
  {
    id: 'condition_heart_disease',
    description: 'Heart disease.',
    ...cardiac,
    applies: (a) => has(a, 'heart_disease'),
  },
  {
    id: 'condition_cancer',
    description: 'Current or recent cancer.',
    ...cardiac,
    applies: (a) => has(a, 'cancer_current_or_recent'),
  },
  {
    id: 'pregnancy_or_postpartum',
    description:
      'Pregnant or under 6 months postpartum: no deficit, pregnancy-safe exercise only, no AI training plan.',
    risk: 'high',
    tags: ['no_deficit', 'pregnancy_safe_only', 'no_ai_training_plan', 'intensity_moderate_max'],
    referral: 'obstetrician',
    applies: (a) => a.pregnancy === 'pregnant' || a.pregnancy === 'postpartum_under_6m',
  },
  {
    id: 'condition_eating_disorder_history',
    description: 'Eating-disorder history: no deficit, calorie numbers hidden by default.',
    risk: 'high',
    tags: ['no_deficit', 'hide_calorie_numbers'],
    referral: 'mental_health',
    applies: (a) => has(a, 'eating_disorder_history'),
  },
  {
    id: 'type1_diabetes_or_insulin',
    description: 'Type 1 diabetes or insulin use: no deficit or fasting; hypoglycaemia caution.',
    risk: 'high',
    tags: ['no_deficit', 'no_fasting', 'hypoglycaemia_caution'],
    referral: 'doctor',
    applies: (a) => has(a, 'type1_diabetes') || takes(a, 'insulin'),
  },
  {
    id: 'oral_diabetes_medication',
    description: 'Oral diabetes medication (some cause hypoglycaemia): no fasting.',
    risk: 'moderate',
    tags: ['no_fasting', 'hypoglycaemia_caution'],
    referral: 'doctor',
    applies: (a) => takes(a, 'oral_diabetes'),
  },
  {
    id: 'condition_metabolic',
    description:
      'Type 2 diabetes, prediabetes, PCOS or thyroid disorder: general guidance only, no treatment diet.',
    risk: 'moderate',
    tags: [],
    referral: 'doctor',
    applies: (a) =>
      (['type2_diabetes', 'prediabetes', 'pcos', 'thyroid_hypo', 'thyroid_hyper'] as const).some(
        (c) => has(a, c),
      ),
  },
  {
    id: 'condition_hypertension',
    description: 'Hypertension: avoid breath-holding (Valsalva) maximal efforts.',
    risk: 'moderate',
    tags: ['no_valsalva_max'],
    referral: 'doctor',
    applies: (a) => has(a, 'hypertension'),
  },
  {
    id: 'blood_pressure_medication',
    description: 'Blood-pressure medication (e.g. beta-blockers): heart-rate zones are unreliable.',
    risk: 'moderate',
    tags: ['heart_rate_targets_unreliable', 'no_valsalva_max'],
    applies: (a) => takes(a, 'blood_pressure'),
  },
  {
    id: 'condition_kidney_or_liver',
    description:
      'Kidney or liver disease: protein at the ICMR RDA only; fluids per doctor; no high-protein targets.',
    risk: 'moderate',
    tags: ['protein_rda_only', 'fluid_guidance_from_doctor'],
    referral: 'doctor',
    applies: (a) => has(a, 'kidney_disease') || has(a, 'liver_disease'),
  },
  {
    id: 'condition_osteoporosis',
    description: 'Osteoporosis: no high-impact work or loaded spinal flexion.',
    risk: 'moderate',
    tags: ['no_high_impact', 'no_loaded_spinal_flexion', 'fall_risk_caution'],
    referral: 'doctor',
    applies: (a) => has(a, 'osteoporosis'),
  },
  {
    id: 'condition_arthritis',
    description: 'Arthritis: low-impact options.',
    risk: 'moderate',
    tags: ['no_high_impact'],
    applies: (a) => has(a, 'arthritis'),
  },
  {
    id: 'condition_epilepsy',
    description: 'Epilepsy: general caution and doctor referral.',
    risk: 'moderate',
    tags: ['fall_risk_caution'],
    referral: 'doctor',
    applies: (a) => has(a, 'epilepsy'),
  },
  {
    id: 'condition_anemia',
    description: 'Anaemia: moderate intensity at most until reviewed.',
    risk: 'moderate',
    tags: ['intensity_moderate_max'],
    referral: 'doctor',
    applies: (a) => has(a, 'anemia'),
  },
  {
    id: 'condition_asthma',
    description: 'Asthma: keep reliever inhaler at hand; warm up gradually.',
    risk: 'low',
    tags: ['asthma_caution'],
    applies: (a) => has(a, 'asthma'),
  },
  {
    id: 'blood_thinner',
    description: 'Blood thinners: avoid activities with a high fall or impact risk.',
    risk: 'moderate',
    tags: ['fall_risk_caution'],
    applies: (a) => takes(a, 'blood_thinner'),
  },
  {
    id: 'condition_other',
    description: 'Other chronic condition not listed: general caution.',
    risk: 'moderate',
    tags: [],
    referral: 'doctor',
    applies: (a) => has(a, 'other'),
  },
  {
    id: 'readiness_chronic_condition_or_medication',
    description: 'PAR-Q+: another chronic condition or prescribed medication for one.',
    risk: 'moderate',
    tags: [],
    applies: (a) => a.readiness.other_chronic_condition || a.readiness.chronic_medication,
  },
  {
    id: 'readiness_bone_joint_problem',
    description: 'PAR-Q+: bone, joint or soft-tissue problem that could worsen with activity.',
    risk: 'moderate',
    tags: ['no_high_impact'],
    applies: (a) => a.readiness.bone_joint_problem,
  },
  ...injuryRules,
];

const RISK_ORDER: Record<AssessedRisk, number> = { low: 0, moderate: 1, high: 2 };

export function assessSafety(answers: SafetyAnswers): SafetyAssessment {
  const matched = SAFETY_RULES.filter((r) => r.applies(answers));
  const cleared = answers.doctorClearance === true;
  const tags = new Set<ConstraintTag>();
  const referrals = new Set<Referral>();
  let risk: AssessedRisk = 'low';
  let requiresClearance = false;

  for (const rule of matched) {
    if (RISK_ORDER[rule.risk] > RISK_ORDER[risk]) risk = rule.risk;
    rule.tags.forEach((t) => tags.add(t));
    if (rule.referral) referrals.add(rule.referral);
    if (rule.clearance && !cleared) {
      requiresClearance = true;
      rule.tagsUntilCleared?.forEach((t) => tags.add(t));
    }
  }

  return {
    riskLevel: risk,
    requiresClearance,
    constraintTags: [...tags].sort(),
    referrals: [...referrals].sort(),
    ruleIds: matched.map((r) => r.id),
    assessorVersion: SAFETY_VERSION,
  };
}
