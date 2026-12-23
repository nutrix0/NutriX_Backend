/**
 * Whether a food or recipe may appear in a user's plan or be suggested to them.
 *
 * Safety issues (diet, allergies, Jain, restrictions, pregnancy) block an item everywhere. Preference
 * issues (dislikes, budget) only lower its rank: the planner relaxes them before leaving a slot empty.
 */
import { forGrams } from './nutrients.js';
import type { DietProfile, LibraryItem, Serving } from './types.js';
import {
  BUDGET_MAX_COST_TIER,
  DIET_RANK,
  type Allergen,
  type DietRestriction,
  type FoodFlag,
} from './vocab.js';

/** Sodium per default serving above which an item is excluded for `low_salt`. */
export const LOW_SALT_MAX_SODIUM_MG_PER_SERVING = 600;

/** Flags excluded for `pregnancy_safe_only`. */
export const PREGNANCY_AVOID_FLAGS: readonly FoodFlag[] = [
  'high_mercury_fish',
  'raw_or_undercooked',
  'unpasteurised',
  'alcohol',
];

export type SafetyIssue =
  | { kind: 'diet'; itemDiet: LibraryItem['dietType']; userDiet: DietProfile['dietType'] }
  | { kind: 'allergen'; allergens: Allergen[] }
  | { kind: 'not_jain' }
  | { kind: 'restriction'; restriction: DietRestriction }
  | { kind: 'pregnancy'; flags: FoodFlag[] }
  | { kind: 'alcohol' };

export type PreferenceIssue =
  { kind: 'disliked' } | { kind: 'over_budget'; costTier: number; maxCostTier: number };

export interface ItemIssues {
  safety: SafetyIssue[];
  preference: PreferenceIssue[];
}

export function defaultServing(item: Pick<LibraryItem, 'servings'>): Serving {
  const s = item.servings.find((x) => x.default) ?? item.servings[0];
  return s ?? { key: '100g', label: { en: '100 g', hi: '100 ग्राम' }, grams: 100 };
}

const RESTRICTION_FLAGS: Partial<Record<DietRestriction, readonly FoodFlag[]>> = {
  no_onion_garlic: ['onion_garlic'],
  no_beef: ['beef'],
  no_pork: ['pork'],
  halal_only: ['pork', 'non_halal_meat'],
  lactose_free: ['lactose'],
  no_mushroom: ['mushroom'],
};

/** Every reason the item doesn't suit the profile. */
export function itemIssues(item: LibraryItem, profile: DietProfile): ItemIssues {
  const safety: SafetyIssue[] = [];
  const preference: PreferenceIssue[] = [];
  const flags = new Set(item.flags);

  if (DIET_RANK[item.dietType] > DIET_RANK[profile.dietType]) {
    safety.push({ kind: 'diet', itemDiet: item.dietType, userDiet: profile.dietType });
  }
  const allergens = item.allergens.filter((a) => profile.allergies.includes(a));
  if (allergens.length) safety.push({ kind: 'allergen', allergens });
  if (profile.jain && !item.jainFriendly) safety.push({ kind: 'not_jain' });

  for (const restriction of profile.restrictions) {
    const blocked =
      restriction === 'gluten_free'
        ? item.allergens.includes('gluten')
        : restriction === 'low_salt'
          ? forGrams(item.per100g, defaultServing(item).grams).sodiumMg >
            LOW_SALT_MAX_SODIUM_MG_PER_SERVING
          : (RESTRICTION_FLAGS[restriction] ?? []).some((f) => flags.has(f));
    if (blocked) safety.push({ kind: 'restriction', restriction });
  }

  if (profile.constraintTags.includes('pregnancy_safe_only')) {
    const hit = PREGNANCY_AVOID_FLAGS.filter((f) => flags.has(f));
    if (hit.length) safety.push({ kind: 'pregnancy', flags: hit });
  }
  // NutriX never plans or suggests alcohol, whatever the profile.
  if (flags.has('alcohol') && !safety.some((s) => s.kind === 'pregnancy'))
    safety.push({ kind: 'alcohol' });

  if (profile.dislikedItemIds.includes(item.id)) preference.push({ kind: 'disliked' });
  const maxCostTier = BUDGET_MAX_COST_TIER[profile.budget];
  if (item.costTier > maxCostTier)
    preference.push({ kind: 'over_budget', costTier: item.costTier, maxCostTier });

  return { safety, preference };
}

/** Safe for the user (preferences ignored). */
export const isAllowed = (item: LibraryItem, profile: DietProfile): boolean =>
  itemIssues(item, profile).safety.length === 0;

/** The items that are safe for the user, in input order. */
export function filterAllowed<T extends LibraryItem>(
  items: readonly T[],
  profile: DietProfile,
): T[] {
  return items.filter((i) => isAllowed(i, profile));
}
