import { localize, type Locale, type LocalizedText } from '../../core/http/locale.js';
import type { Insight, InsightCode } from '../../engine/progress/insights.js';
import type { WeightStatement } from '../../engine/progress/weight.js';

/** Replaces `{name}` placeholders; numbers are shown with at most one decimal. */
export function fill(template: string, params: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (m, key: string) => {
    const v = params[key];
    if (v === undefined) return m;
    return typeof v === 'number' ? String(Math.round(v * 10) / 10) : v;
  });
}

export const INSIGHT_MESSAGES: Record<InsightCode, LocalizedText> = {
  weight_trend_on_track: {
    en: 'Your weight trend is moving at about {rateKgPerWeek} kg a week, in line with your plan.',
    hi: 'आपका वज़न लगभग {rateKgPerWeek} किलो प्रति सप्ताह की दर से बदल रहा है, जो आपके प्लान के अनुसार है।',
  },
  weight_trend_slower: {
    en: 'Your weight trend is changing more slowly than planned (about {rateKgPerWeek} kg a week). Small, steady changes still count.',
    hi: 'आपका वज़न योजना से धीरे बदल रहा है (लगभग {rateKgPerWeek} किलो प्रति सप्ताह)। छोटे, लगातार बदलाव भी मायने रखते हैं।',
  },
  weight_trend_faster: {
    en: 'Your weight trend is changing faster than planned (about {rateKgPerWeek} kg a week). Make sure you are eating enough.',
    hi: 'आपका वज़न योजना से तेज़ बदल रहा है (लगभग {rateKgPerWeek} किलो प्रति सप्ताह)। ध्यान रखें कि आप पर्याप्त खा रहे हैं।',
  },
  weight_trend_stable: {
    en: 'Your weight has been stable.',
    hi: 'आपका वज़न स्थिर रहा है।',
  },
  weight_need_more_weigh_ins: {
    en: 'Weigh in a few times a week to see a reliable trend (we need at least 3 weigh-ins over 7 days).',
    hi: 'भरोसेमंद रुझान देखने के लिए हफ़्ते में कुछ बार वज़न दर्ज करें (कम से कम 7 दिनों में 3 बार चाहिए)।',
  },
  protein_below_target_most_days: {
    en: 'Protein was below your target on {days} of {loggedDays} logged days.',
    hi: '{loggedDays} दर्ज दिनों में से {days} दिन प्रोटीन आपके लक्ष्य से कम रहा।',
  },
  protein_target_met_most_days: {
    en: 'You reached your protein target on {days} of {loggedDays} logged days.',
    hi: '{loggedDays} दर्ज दिनों में से {days} दिन आपने प्रोटीन लक्ष्य पूरा किया।',
  },
  calories_above_range_most_days: {
    en: 'Calories were above your range on {days} of {loggedDays} logged days.',
    hi: '{loggedDays} दर्ज दिनों में से {days} दिन कैलोरी आपकी सीमा से ज़्यादा रही।',
  },
  calories_below_range_most_days: {
    en: 'Calories were below your range on {days} of {loggedDays} logged days.',
    hi: '{loggedDays} दर्ज दिनों में से {days} दिन कैलोरी आपकी सीमा से कम रही।',
  },
  calories_in_range_most_days: {
    en: 'Calories were within your range on {days} of {loggedDays} logged days.',
    hi: '{loggedDays} दर्ज दिनों में से {days} दिन कैलोरी आपकी सीमा में रही।',
  },
  logging_gaps: {
    en: 'You logged food on {loggedDays} of {days} days. Logging more days gives a clearer picture.',
    hi: 'आपने {days} में से {loggedDays} दिन भोजन दर्ज किया। ज़्यादा दिन दर्ज करने से तस्वीर साफ़ होती है।',
  },
  workouts_all_done: {
    en: 'You completed all {scheduled} scheduled workouts. Great work!',
    hi: 'आपने सभी {scheduled} तय वर्कआउट पूरे किए। बहुत बढ़िया!',
  },
  workouts_mostly_done: {
    en: 'You completed {done} of {scheduled} scheduled workouts.',
    hi: 'आपने {scheduled} में से {done} तय वर्कआउट पूरे किए।',
  },
  workouts_missed_many: {
    en: 'You completed {done} of {scheduled} scheduled workouts. A shorter plan may be easier to keep up.',
    hi: 'आपने {scheduled} में से {done} तय वर्कआउट पूरे किए। छोटा प्लान निभाना आसान हो सकता है।',
  },
  water_target_met_most_days: {
    en: 'You reached your water target on {days} of {loggedDays} days.',
    hi: '{loggedDays} में से {days} दिन आपने पानी का लक्ष्य पूरा किया।',
  },
  water_below_target_most_days: {
    en: 'Water was below your target on {days} of {loggedDays} days.',
    hi: '{loggedDays} में से {days} दिन पानी आपके लक्ष्य से कम रहा।',
  },
  sleep_short: {
    en: 'You slept {avgHours} hours a night on average. Most adults need 7–9 hours.',
    hi: 'आपने औसतन {avgHours} घंटे प्रति रात नींद ली। ज़्यादातर वयस्कों को 7–9 घंटे चाहिए।',
  },
  new_personal_records: {
    en: 'You set {count} new personal records.',
    hi: 'आपने {count} नए पर्सनल रिकॉर्ड बनाए।',
  },
};

export const insightView = (i: Insight, locale: Locale) => ({
  ...i,
  message: fill(localize(INSIGHT_MESSAGES[i.code], locale), i.params),
});

export const WEIGHT_STATEMENT_MESSAGES: Record<WeightStatement, LocalizedText> = {
  insufficient_data: {
    en: 'Not enough weigh-ins yet to show a trend.',
    hi: 'रुझान दिखाने के लिए अभी पर्याप्त वज़न दर्ज नहीं हैं।',
  },
  stable: { en: 'Your weight is stable.', hi: 'आपका वज़न स्थिर है।' },
  losing: {
    en: 'Your weight trend is going down by about {rate} kg a week.',
    hi: 'आपका वज़न लगभग {rate} किलो प्रति सप्ताह घट रहा है।',
  },
  gaining: {
    en: 'Your weight trend is going up by about {rate} kg a week.',
    hi: 'आपका वज़न लगभग {rate} किलो प्रति सप्ताह बढ़ रहा है।',
  },
  no_clear_change: {
    en: 'Your weigh-ins vary too much to show a clear direction yet.',
    hi: 'आपके वज़न में इतना उतार-चढ़ाव है कि अभी साफ़ दिशा नहीं दिखती।',
  },
};

export const NOTIFICATION_CODES = [
  'workout_reminder',
  'meal_logging_reminder',
  'water_reminder',
  'weekly_report_ready',
  'achievement_earned',
  'campaign',
  'support_reply',
] as const;
export type NotificationCode = (typeof NOTIFICATION_CODES)[number];

/** Title and body per notification code; params fill `{placeholders}`. */
export const NOTIFICATION_MESSAGES: Record<
  NotificationCode,
  { title: LocalizedText; body: LocalizedText }
> = {
  workout_reminder: {
    title: { en: 'Workout today', hi: 'आज वर्कआउट है' },
    body: {
      en: "Today's workout: {title}. You've got this!",
      hi: 'आज का वर्कआउट: {title}। आप कर सकते हैं!',
    },
  },
  meal_logging_reminder: {
    title: { en: 'Log your meals', hi: 'अपना भोजन दर्ज करें' },
    body: {
      en: "You haven't logged any food today. A quick log keeps your streak going.",
      hi: 'आज आपने कोई भोजन दर्ज नहीं किया। जल्दी से दर्ज करें और अपनी स्ट्रीक जारी रखें।',
    },
  },
  water_reminder: {
    title: { en: 'Time for water', hi: 'पानी पीने का समय' },
    body: {
      en: "You've had {ml} ml of your {targetMl} ml today.",
      hi: 'आज आपने {targetMl} ml में से {ml} ml पानी पिया है।',
    },
  },
  weekly_report_ready: {
    title: { en: 'Your weekly report is ready', hi: 'आपकी साप्ताहिक रिपोर्ट तैयार है' },
    body: {
      en: 'See how your week from {weekStart} went.',
      hi: '{weekStart} से शुरू हुए हफ़्ते का हाल देखें।',
    },
  },
  achievement_earned: {
    title: { en: 'New badge: {badge}', hi: 'नया बैज: {badge}' },
    body: { en: '{description}', hi: '{description}' },
  },
  // Staff-written text, sent as `title__en` / `title__hi` (and body) params.
  campaign: {
    title: { en: '{title}', hi: '{title}' },
    body: { en: '{body}', hi: '{body}' },
  },
  support_reply: {
    title: { en: 'Support replied', hi: 'सहायता का जवाब आया' },
    body: {
      en: 'We replied to your request #{number}: {subject}',
      hi: 'आपके अनुरोध #{number} का जवाब: {subject}',
    },
  },
};

export function notificationText(
  code: string,
  params: Readonly<Record<string, string | number>>,
  locale: Locale,
): { title: string; body: string } {
  const m = NOTIFICATION_MESSAGES[code as NotificationCode] as
    (typeof NOTIFICATION_MESSAGES)[NotificationCode] | undefined;
  if (!m) return { title: 'NutriX', body: '' };
  // Localized params (badge names, workout titles) come as `name__en` / `name__hi` pairs.
  const p: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(params)) {
    const m = /^(\w+?)__(en|hi)$/.exec(k);
    if (!m) p[k] = v;
    else if (m[2] === locale && m[1]) p[m[1]] = v;
  }
  return { title: fill(localize(m.title, locale), p), body: fill(localize(m.body, locale), p) };
}
