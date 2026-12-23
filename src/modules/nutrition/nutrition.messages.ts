import { localize, type Locale, type LocalizedText } from '../../core/http/locale.js';
import type { SafetyIssue } from '../../engine/nutrition/eligibility.js';
import type { PlannerNote, PlannerNoteCode } from '../../engine/nutrition/planner.js';
import type { MealPlanIssue, MealPlanIssueCode } from '../../engine/nutrition/validator.js';
import type {
  Allergen,
  DietRestriction,
  DietType,
  MealSlot,
} from '../../engine/nutrition/vocab.js';

/** Messages for meal plan issues. `{name}` placeholders take the issue's params. */
export const MEAL_PLAN_ISSUE_MESSAGES: Record<MealPlanIssueCode, LocalizedText> = {
  item_unknown: {
    en: 'This dish is no longer in the food library.',
    hi: 'यह व्यंजन अब फ़ूड लाइब्रेरी में नहीं है।',
  },
  item_unsafe: {
    en: '{item} does not suit your diet or health answers. Swap it.',
    hi: '{item} आपकी डाइट या स्वास्थ्य जवाबों के अनुकूल नहीं है। इसे बदलें।',
  },
  serving_unknown: { en: 'Unknown portion for {item}.', hi: '{item} के लिए अनजान मात्रा।' },
  quantity_invalid: {
    en: 'Portions must be more than 0 and at most {max}.',
    hi: 'मात्रा 0 से ज़्यादा और अधिकतम {max} होनी चाहिए।',
  },
  slot_empty: {
    en: '{slot} must not be skipped with your health answers.',
    hi: 'आपके स्वास्थ्य जवाबों के साथ {slot} नहीं छोड़ना चाहिए।',
  },
  slot_duplicate: { en: '{slot} appears twice on one day.', hi: 'एक दिन में {slot} दो बार है।' },
  meal_too_many_items: {
    en: 'A meal can have at most {max} items.',
    hi: 'एक भोजन में अधिकतम {max} चीज़ें हो सकती हैं।',
  },
  day_below_floor: {
    en: 'About {kcal} kcal is below the safe minimum of {floor} kcal for you.',
    hi: 'लगभग {kcal} kcal आपके लिए सुरक्षित न्यूनतम {floor} kcal से कम है।',
  },
  day_kcal_off_target: {
    en: 'This day has about {kcal} kcal; your target is {target} kcal.',
    hi: 'इस दिन लगभग {kcal} kcal हैं; आपका लक्ष्य {target} kcal है।',
  },
  protein_below_target: {
    en: 'Protein is {proteinG} g; aim for about {target} g.',
    hi: 'प्रोटीन {proteinG} ग्राम है; लगभग {target} ग्राम का लक्ष्य रखें।',
  },
  fibre_below_target: {
    en: 'Fibre is {fibreG} g; aim for about {target} g (add vegetables, dal or whole grains).',
    hi: 'फ़ाइबर {fibreG} ग्राम है; लगभग {target} ग्राम का लक्ष्य रखें (सब्ज़ी, दाल या साबुत अनाज जोड़ें)।',
  },
  sodium_high: {
    en: 'Sodium is about {sodiumMg} mg; keep it under {max} mg.',
    hi: 'सोडियम लगभग {sodiumMg} mg है; इसे {max} mg से कम रखें।',
  },
  item_disliked: { en: 'You said you dislike {item}.', hi: 'आपने कहा था कि आपको {item} पसंद नहीं है।' },
  recipe_repeated: {
    en: '{item} appears {count} times this week at {slot}.',
    hi: '{item} इस हफ़्ते {slot} में {count} बार है।',
  },
  over_budget: {
    en: '{item} is above your food budget.',
    hi: '{item} आपके खाने के बजट से ज़्यादा है।',
  },
  slot_missing: { en: '{slot} is missing on this day.', hi: 'इस दिन {slot} नहीं है।' },
  slot_not_in_profile: {
    en: '{slot} is not one of your usual meals.',
    hi: '{slot} आपके सामान्य भोजन में शामिल नहीं है।',
  },
};

export const PLANNER_NOTE_MESSAGES: Record<PlannerNoteCode, LocalizedText> = {
  slot_unfilled: {
    en: 'No dish in the library fits {slot} with your diet and health answers yet.',
    hi: 'आपकी डाइट और स्वास्थ्य जवाबों के अनुसार {slot} के लिए अभी लाइब्रेरी में कोई व्यंजन नहीं है।',
  },
  day_kcal_off_target: {
    en: 'One day is about {kcal} kcal against your target of {target} kcal; adjust portions if you like.',
    hi: 'एक दिन में लगभग {kcal} kcal हैं जबकि लक्ष्य {target} kcal है; चाहें तो मात्रा बदलें।',
  },
  protein_below_target: {
    en: 'One day has {proteinG} g protein against {target} g; add curd, dal, paneer, eggs or sprouts.',
    hi: 'एक दिन में {proteinG} ग्राम प्रोटीन है जबकि लक्ष्य {target} ग्राम है; दही, दाल, पनीर, अंडे या अंकुरित अनाज जोड़ें।',
  },
  variety_relaxed: {
    en: 'Few dishes fit your choices, so some repeat more often.',
    hi: 'आपकी पसंद के अनुसार कम व्यंजन हैं, इसलिए कुछ ज़्यादा बार दोहराए गए हैं।',
  },
  budget_relaxed: {
    en: 'A few dishes are a little above your budget because nothing cheaper fitted.',
    hi: 'कुछ व्यंजन आपके बजट से थोड़े ऊपर हैं क्योंकि कोई सस्ता विकल्प नहीं मिला।',
  },
  dislikes_relaxed: {
    en: 'A dish you dislike was used because nothing else fitted.',
    hi: 'एक नापसंद व्यंजन इस्तेमाल हुआ क्योंकि कोई और विकल्प नहीं मिला।',
  },
};

export const SLOT_NAMES: Record<MealSlot, LocalizedText> = {
  breakfast: { en: 'Breakfast', hi: 'नाश्ता' },
  mid_morning: { en: 'Mid-morning snack', hi: 'दोपहर से पहले का नाश्ता' },
  lunch: { en: 'Lunch', hi: 'दोपहर का खाना' },
  evening_snack: { en: 'Evening snack', hi: 'शाम का नाश्ता' },
  dinner: { en: 'Dinner', hi: 'रात का खाना' },
  bedtime: { en: 'Bedtime', hi: 'सोने से पहले' },
};

const DIET_NAMES: Record<DietType, LocalizedText> = {
  vegan: { en: 'vegan', hi: 'वीगन' },
  vegetarian: { en: 'vegetarian', hi: 'शाकाहारी' },
  eggetarian: { en: 'eggetarian', hi: 'अंडाहारी' },
  non_vegetarian: { en: 'non-vegetarian', hi: 'मांसाहारी' },
};

const ALLERGEN_NAMES: Record<Allergen, LocalizedText> = {
  milk: { en: 'milk', hi: 'दूध' },
  gluten: { en: 'gluten', hi: 'ग्लूटेन' },
  peanut: { en: 'peanut', hi: 'मूंगफली' },
  tree_nut: { en: 'tree nuts', hi: 'मेवे' },
  soy: { en: 'soy', hi: 'सोया' },
  egg: { en: 'egg', hi: 'अंडा' },
  fish: { en: 'fish', hi: 'मछली' },
  shellfish: { en: 'shellfish', hi: 'शेलफ़िश' },
  sesame: { en: 'sesame', hi: 'तिल' },
  mustard: { en: 'mustard', hi: 'सरसों' },
};

const RESTRICTION_NAMES: Record<DietRestriction, LocalizedText> = {
  no_onion_garlic: { en: 'no onion or garlic', hi: 'प्याज़-लहसुन नहीं' },
  no_beef: { en: 'no beef', hi: 'बीफ़ नहीं' },
  no_pork: { en: 'no pork', hi: 'पोर्क नहीं' },
  halal_only: { en: 'halal only', hi: 'सिर्फ़ हलाल' },
  lactose_free: { en: 'lactose-free', hi: 'लैक्टोज़-मुक्त' },
  gluten_free: { en: 'gluten-free', hi: 'ग्लूटेन-मुक्त' },
  low_salt: { en: 'low salt', hi: 'कम नमक' },
  no_mushroom: { en: 'no mushroom', hi: 'मशरूम नहीं' },
};

export interface SafetyReasonView {
  kind: SafetyIssue['kind'];
  message: string;
}

/** Why an item doesn't suit the user, in plain language. */
export function safetyReasonView(issue: SafetyIssue, locale: Locale): SafetyReasonView {
  const t = (text: LocalizedText) => localize(text, locale);
  const hi = locale === 'hi';
  switch (issue.kind) {
    case 'diet':
      return {
        kind: issue.kind,
        message: hi
          ? `यह ${t(DIET_NAMES[issue.itemDiet])} है; आपकी डाइट ${t(DIET_NAMES[issue.userDiet])} है।`
          : `This is ${t(DIET_NAMES[issue.itemDiet])}; your diet is ${t(DIET_NAMES[issue.userDiet])}.`,
      };
    case 'allergen': {
      const list = issue.allergens.map((a) => t(ALLERGEN_NAMES[a])).join(', ');
      return {
        kind: issue.kind,
        message: hi
          ? `इसमें ${list} है, जिससे आपको एलर्जी है।`
          : `Contains ${list}, which you are allergic to.`,
      };
    }
    case 'not_jain':
      return {
        kind: issue.kind,
        message: hi ? 'यह जैन आहार के अनुकूल नहीं है।' : 'Not suitable for a Jain diet.',
      };
    case 'restriction':
      return {
        kind: issue.kind,
        message: hi
          ? `आपकी पसंद "${t(RESTRICTION_NAMES[issue.restriction])}" के अनुकूल नहीं है।`
          : `Doesn't fit your choice: ${t(RESTRICTION_NAMES[issue.restriction])}.`,
      };
    case 'pregnancy':
      return {
        kind: issue.kind,
        message: hi
          ? 'गर्भावस्था में इससे बचने की सलाह दी जाती है।'
          : 'Usually advised against during pregnancy.',
      };
    case 'alcohol':
      return {
        kind: issue.kind,
        message: hi ? 'NutriX शराब का सुझाव नहीं देता।' : 'NutriX does not suggest alcohol.',
      };
  }
}

function format(template: string, params: Record<string, unknown> | undefined): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = params?.[key];
    if (value === undefined) return match;
    if (Array.isArray(value)) return value.join(', ');
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return `${value}`;
    return JSON.stringify(value);
  });
}

/** Swaps slugs and slot codes in params for display names. */
function displayParams(
  params: Record<string, unknown> | undefined,
  locale: Locale,
  nameOf: (slug: string) => string | undefined,
): Record<string, unknown> | undefined {
  if (!params) return params;
  const out: Record<string, unknown> = { ...params };
  if (typeof out.item === 'string') out.item = nameOf(out.item) ?? out.item;
  if (typeof out.slot === 'string' && out.slot in SLOT_NAMES) {
    out.slot = localize(SLOT_NAMES[out.slot as MealSlot], locale);
  }
  return out;
}

export interface MealPlanIssueView extends MealPlanIssue {
  message: string;
}

export const mealIssueView = (
  issue: MealPlanIssue,
  locale: Locale,
  nameOf: (slug: string) => string | undefined,
): MealPlanIssueView => ({
  ...issue,
  message: format(
    localize(MEAL_PLAN_ISSUE_MESSAGES[issue.code], locale),
    displayParams(issue.params, locale, nameOf),
  ),
});

export const plannerNoteView = (note: PlannerNote, locale: Locale) => ({
  ...note,
  message: format(
    localize(PLANNER_NOTE_MESSAGES[note.code], locale),
    displayParams(
      { ...note.params, ...(note.slot ? { slot: note.slot } : {}) },
      locale,
      () => undefined,
    ),
  ),
});
