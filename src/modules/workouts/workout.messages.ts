import { localize, type Locale, type LocalizedText } from '../../core/http/locale.js';
import type { BuilderNote } from '../../engine/workout/builder.js';
import type { PlanIssue, PlanIssueCode } from '../../engine/workout/validator.js';

/** Messages for plan issues. `{name}` placeholders take the issue's params. */
export const PLAN_ISSUE_MESSAGES: Record<PlanIssueCode, LocalizedText> = {
  exercise_unknown: {
    en: 'This exercise is not in the library.',
    hi: 'यह एक्सरसाइज़ लाइब्रेरी में नहीं है।',
  },
  exercise_contraindicated: {
    en: '{exercise} is not advised with your health answers ({tags}). Choose an alternative.',
    hi: 'आपके स्वास्थ्य जवाबों ({tags}) के साथ {exercise} की सलाह नहीं दी जाती। कोई विकल्प चुनें।',
  },
  impact_above_cap: {
    en: '{exercise} is {impact} impact; your plan is limited to {cap} intensity.',
    hi: '{exercise} {impact} इम्पैक्ट है; आपका प्लान {cap} तीव्रता तक सीमित है।',
  },
  rpe_above_cap: {
    en: 'Target effort is above your limit of RPE {max}.',
    hi: 'लक्ष्य मेहनत आपकी सीमा RPE {max} से ज़्यादा है।',
  },
  target_missing: {
    en: 'Set a target ({expected}) for this exercise.',
    hi: 'इस एक्सरसाइज़ के लिए लक्ष्य ({expected}) सेट करें।',
  },
  rep_range_invalid: {
    en: 'The lowest reps must not be above the highest.',
    hi: 'न्यूनतम रेप्स अधिकतम से ज़्यादा नहीं हो सकते।',
  },
  duration_range_invalid: {
    en: 'The shortest time must not be above the longest.',
    hi: 'न्यूनतम समय अधिकतम से ज़्यादा नहीं हो सकता।',
  },
  day_empty: {
    en: 'Add at least one exercise to this day.',
    hi: 'इस दिन कम से कम एक एक्सरसाइज़ जोड़ें।',
  },
  duplicate_day_index: { en: 'Two days have the same number.', hi: 'दो दिनों का नंबर एक ही है।' },
  schedule_empty: {
    en: 'Schedule at least one day of the week.',
    hi: 'हफ़्ते का कम से कम एक दिन तय करें।',
  },
  schedule_duplicate_weekday: {
    en: 'A weekday is scheduled twice.',
    hi: 'एक ही वार दो बार तय है।',
  },
  schedule_unknown_day: {
    en: 'The schedule points to a day that does not exist.',
    hi: 'शेड्यूल ऐसे दिन की ओर इशारा करता है जो मौजूद नहीं है।',
  },
  day_too_long: {
    en: 'About {minutes} minutes is too long for one session (max {max}).',
    hi: 'लगभग {minutes} मिनट एक सेशन के लिए बहुत लंबा है (अधिकतम {max})।',
  },
  volume_above_safe_max: {
    en: '{sets} weekly sets for {muscle} is more than the safe maximum of {max}.',
    hi: '{muscle} के लिए हफ़्ते में {sets} सेट सुरक्षित सीमा {max} से ज़्यादा हैं।',
  },
  equipment_missing: {
    en: '{exercise} needs equipment you have not listed: {equipment}.',
    hi: '{exercise} के लिए ऐसा उपकरण चाहिए जो आपने नहीं बताया: {equipment}।',
  },
  location_mismatch: {
    en: '{exercise} is a gym exercise; you train at home.',
    hi: '{exercise} जिम की एक्सरसाइज़ है; आप घर पर ट्रेन करते हैं।',
  },
  difficulty_above_level: {
    en: '{exercise} is harder than usual for your level ({difficulty}/5).',
    hi: '{exercise} आपके स्तर के लिए सामान्य से कठिन है ({difficulty}/5)।',
  },
  session_over_time: {
    en: 'This day takes about {minutes} minutes; you planned {sessionMinutes}.',
    hi: 'इस दिन में लगभग {minutes} मिनट लगेंगे; आपने {sessionMinutes} तय किए थे।',
  },
  volume_below_target: {
    en: '{muscle}: {sets} sets a week is below the suggested {min}.',
    hi: '{muscle}: हफ़्ते में {sets} सेट सुझाए गए {min} से कम हैं।',
  },
  volume_above_target: {
    en: '{muscle}: {sets} sets a week is above the suggested {max}; recovery may suffer.',
    hi: '{muscle}: हफ़्ते में {sets} सेट सुझाए गए {max} से ज़्यादा हैं; रिकवरी पर असर पड़ सकता है।',
  },
  same_muscles_consecutive_days: {
    en: 'The same muscles ({muscles}) are trained hard on back-to-back days ({days}).',
    hi: 'एक ही मांसपेशियों ({muscles}) पर लगातार दो दिन ({days}) ज़ोर है।',
  },
  schedule_differs_from_profile: {
    en: 'This plan has {scheduled} days a week; your profile says {daysPerWeek}.',
    hi: 'इस प्लान में हफ़्ते के {scheduled} दिन हैं; आपकी प्रोफ़ाइल में {daysPerWeek} हैं।',
  },
  day_not_scheduled: {
    en: 'This day is not on the weekly schedule.',
    hi: 'यह दिन साप्ताहिक शेड्यूल में नहीं है।',
  },
};

export const BUILDER_NOTE_MESSAGES: Record<BuilderNote, LocalizedText> = {
  volume_limited_by_time: {
    en: 'Your session length limits weekly volume; longer or extra sessions would add more.',
    hi: 'आपके सेशन की अवधि साप्ताहिक वॉल्यूम को सीमित करती है; लंबे या ज़्यादा सेशन से वॉल्यूम बढ़ेगा।',
  },
  slot_skipped_no_exercise: {
    en: 'Some movements were left out because no suitable exercise fits your equipment and health answers.',
    hi: 'कुछ मूवमेंट छोड़े गए क्योंकि आपके उपकरण और स्वास्थ्य जवाबों के अनुसार कोई उपयुक्त एक्सरसाइज़ नहीं मिली।',
  },
  low_intensity_programme: {
    en: 'Based on your health answers this is a gentle, low-intensity programme.',
    hi: 'आपके स्वास्थ्य जवाबों के आधार पर यह एक हल्का, कम तीव्रता वाला प्रोग्राम है।',
  },
  beginner_extra_days_as_recovery: {
    en: 'As a beginner you get three strength days; the other days are light cardio and mobility.',
    hi: 'शुरुआती के तौर पर आपको तीन स्ट्रेंथ दिन मिलते हैं; बाकी दिन हल्का कार्डियो और मोबिलिटी हैं।',
  },
};

function format(template: string, params: PlanIssue['params']): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = params?.[key];
    if (value === undefined) return match;
    return Array.isArray(value) ? value.join(', ') : String(value);
  });
}

export interface PlanIssueView extends PlanIssue {
  message: string;
}

const WEEKDAY_NAMES = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  hi: ['रविवार', 'सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार'],
} as const;

/** Display-only params derived from the issue (e.g. weekday numbers → names). */
function displayParams(issue: PlanIssue, locale: Locale): PlanIssue['params'] {
  const weekdays = issue.params?.weekdays;
  if (!Array.isArray(weekdays)) return issue.params;
  const names = WEEKDAY_NAMES[locale === 'hi' ? 'hi' : 'en'];
  const days = (weekdays as readonly string[])
    .map((d) => names[Number(d)] ?? d)
    .join(locale === 'hi' ? ' और ' : ' and ');
  return { ...issue.params, days };
}

export const issueView = (issue: PlanIssue, locale: Locale): PlanIssueView => ({
  ...issue,
  message: format(localize(PLAN_ISSUE_MESSAGES[issue.code], locale), displayParams(issue, locale)),
});

export const noteView = (code: BuilderNote, locale: Locale) => ({
  code,
  message: localize(BUILDER_NOTE_MESSAGES[code], locale),
});
