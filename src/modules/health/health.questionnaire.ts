import { z } from 'zod';
import type { LocalizedText } from '../../core/http/locale.js';

export const QUESTIONNAIRE_VERSION = 1;

/**
 * Pre-exercise readiness questions, adapted from the PAR-Q+ general health section.
 * A "yes" to any of them means a doctor should clear the user before vigorous training
 * (enforced by the safety engine in Phase 3).
 */
export const READINESS_QUESTIONS = [
  {
    id: 'heart_condition',
    text: {
      en: 'Has a doctor ever said you have a heart condition or high blood pressure?',
      hi: 'क्या किसी डॉक्टर ने कभी कहा है कि आपको हृदय रोग या उच्च रक्तचाप है?',
    },
  },
  {
    id: 'chest_pain',
    text: {
      en: 'Do you feel pain in your chest at rest, during daily activities, or when you exercise?',
      hi: 'क्या आपको आराम के समय, रोज़मर्रा के काम या व्यायाम के दौरान सीने में दर्द होता है?',
    },
  },
  {
    id: 'dizziness',
    text: {
      en: 'In the past 12 months, have you lost balance because of dizziness or lost consciousness?',
      hi: 'पिछले 12 महीनों में क्या आपने चक्कर के कारण संतुलन खोया है या बेहोश हुए हैं?',
    },
  },
  {
    id: 'other_chronic_condition',
    text: {
      en: 'Have you been diagnosed with another chronic condition (other than heart disease or high blood pressure)?',
      hi: 'क्या आपको कोई अन्य दीर्घकालिक बीमारी है (हृदय रोग या उच्च रक्तचाप के अलावा)?',
    },
  },
  {
    id: 'chronic_medication',
    text: {
      en: 'Are you currently taking prescribed medication for a chronic condition?',
      hi: 'क्या आप किसी दीर्घकालिक बीमारी के लिए डॉक्टर की लिखी दवा ले रहे हैं?',
    },
  },
  {
    id: 'bone_joint_problem',
    text: {
      en: 'Do you have a bone, joint or soft-tissue problem that could get worse with more activity?',
      hi: 'क्या आपको हड्डी, जोड़ या मांसपेशी की कोई समस्या है जो ज़्यादा गतिविधि से बढ़ सकती है?',
    },
  },
  {
    id: 'medically_supervised_only',
    text: {
      en: 'Has a doctor ever said you should only do medically supervised physical activity?',
      hi: 'क्या किसी डॉक्टर ने कहा है कि आपको केवल चिकित्सकीय निगरानी में ही व्यायाम करना चाहिए?',
    },
  },
] as const satisfies readonly { id: string; text: LocalizedText }[];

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

export const PREGNANCY_STATUS = [
  'not_applicable',
  'pregnant',
  'postpartum_under_6m',
  'trying',
  'none',
] as const;

const readinessShape = Object.fromEntries(READINESS_QUESTIONS.map((q) => [q.id, z.boolean()])) as {
  [K in (typeof READINESS_QUESTIONS)[number]['id']]: z.ZodBoolean;
};

const unique = <T extends z.ZodType>(item: T, max: number) =>
  z
    .array(item)
    .max(max)
    .refine((a) => new Set(a).size === a.length, 'must not contain duplicates');

export const HealthAnswers = z
  .object({
    readiness: z.object(readinessShape).strict(),
    conditions: unique(z.enum(CONDITIONS), CONDITIONS.length).default([]),
    medications: unique(z.enum(MEDICATION_CATEGORIES), MEDICATION_CATEGORIES.length).default([]),
    injuries: z
      .array(
        z
          .object({
            area: z.enum(INJURY_AREAS),
            current: z.boolean().describe('Still painful or under treatment'),
            note: z.string().trim().max(200).optional(),
          })
          .strict(),
      )
      .max(10)
      .default([]),
    pregnancy: z.enum(PREGNANCY_STATUS).default('not_applicable'),
    /** Free text the user wants considered; never sent to analytics. */
    otherNotes: z.string().trim().max(500).optional(),
  })
  .strict()
  .meta({
    id: 'HealthAnswers',
    example: {
      readiness: {
        heart_condition: false,
        chest_pain: false,
        dizziness: false,
        other_chronic_condition: true,
        chronic_medication: true,
        bone_joint_problem: false,
        medically_supervised_only: false,
      },
      conditions: ['thyroid_hypo'],
      medications: ['thyroid'],
      injuries: [{ area: 'knee', current: false }],
      pregnancy: 'none',
    },
  });

export type HealthAnswers = z.output<typeof HealthAnswers>;

const option = (id: string) => ({ id });

/** The questionnaire as clients render it. Labels for enums are localised on the client. */
export function questionnaireFor(locale: 'en' | 'hi') {
  return {
    version: QUESTIONNAIRE_VERSION,
    readiness: READINESS_QUESTIONS.map((q) => ({
      id: q.id,
      text: locale === 'hi' ? q.text.hi : q.text.en,
    })),
    conditions: CONDITIONS.map(option),
    medications: MEDICATION_CATEGORIES.map(option),
    injuryAreas: INJURY_AREAS.map(option),
    pregnancy: PREGNANCY_STATUS.map(option),
  };
}

export const QuestionnaireResponse = z
  .object({
    version: z.number().int(),
    readiness: z.array(z.object({ id: z.string(), text: z.string() })),
    conditions: z.array(z.object({ id: z.string() })),
    medications: z.array(z.object({ id: z.string() })),
    injuryAreas: z.array(z.object({ id: z.string() })),
    pregnancy: z.array(z.object({ id: z.string() })),
  })
  .meta({ id: 'HealthQuestionnaire' });
