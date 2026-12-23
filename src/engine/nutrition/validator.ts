/**
 * Meal plan validation: the same rules for template, custom and (later) AI plans.
 * Errors block saving; warnings are saved and shown. Nutrients are recomputed from the library,
 * never trusted from the plan document.
 */
import { itemIssues, type SafetyIssue } from './eligibility.js';
import { roundNutrients, sumNutrients, type Nutrients } from './nutrients.js';
import {
  MAX_ITEMS_PER_MEAL,
  MAX_QUANTITY,
  plannedItem,
  servingOf,
  type MealPlanBody,
} from './planner.js';
import type { DietProfile, LibraryItem, NutritionTargets } from './types.js';
import { SLOTS_FOR_MEALS, type MealSlot } from './vocab.js';

export const MEAL_VALIDATOR_VERSION = '1.0.0';

export const MEAL_PLAN_LIMITS = {
  /** A day below kcalRange.min by more than this share is refused. */
  floorTolerance: 0.15,
  kcalTolerance: 0.1,
  proteinMinShare: 0.9,
  fibreMinShare: 0.7,
  sodiumMaxMg: 2300,
  sodiumMaxMgLowSalt: 2000,
  maxRecipeRepeatsPerWeek: 2,
  maxItemsPerMeal: MAX_ITEMS_PER_MEAL,
} as const;

export const MEAL_PLAN_ISSUE_CODES = [
  // Errors
  'item_unknown',
  'item_unsafe',
  'serving_unknown',
  'quantity_invalid',
  'slot_empty',
  'slot_duplicate',
  'meal_too_many_items',
  'day_below_floor',
  // Warnings
  'day_kcal_off_target',
  'protein_below_target',
  'fibre_below_target',
  'sodium_high',
  'item_disliked',
  'recipe_repeated',
  'over_budget',
  'slot_missing',
  'slot_not_in_profile',
] as const;
export type MealPlanIssueCode = (typeof MEAL_PLAN_ISSUE_CODES)[number];

export interface MealPlanIssue {
  code: MealPlanIssueCode;
  /** Location, e.g. `days.2.meals.1.items.0`. */
  path: string;
  params?: Record<string, string | number | readonly string[]>;
}

export interface MealPlanValidation {
  validatorVersion: string;
  valid: boolean;
  errors: MealPlanIssue[];
  warnings: MealPlanIssue[];
  /** Recomputed day totals, in plan order. */
  dayTotals: Nutrients[];
}

/** Plain-language reasons for a safety issue (codes, localized by the API layer). */
export function safetyReasons(issues: readonly SafetyIssue[]): string[] {
  return issues.map((i) =>
    i.kind === 'allergen'
      ? `allergen:${i.allergens.join(',')}`
      : i.kind === 'restriction'
        ? `restriction:${i.restriction}`
        : i.kind === 'pregnancy'
          ? `pregnancy:${i.flags.join(',')}`
          : i.kind,
  );
}

/** Plan shape the validator needs: items may come without stored nutrients. */
export interface ValidatableMealPlan {
  days: readonly {
    localDate?: string;
    meals: readonly {
      slot: MealSlot;
      items: readonly { itemId: string; servingKey: string; quantity: number }[];
    }[];
  }[];
}

export function validateMealPlan(
  plan: ValidatableMealPlan | MealPlanBody,
  profile: DietProfile,
  targets: NutritionTargets,
  library: ReadonlyMap<string, LibraryItem>,
): MealPlanValidation {
  const errors: MealPlanIssue[] = [];
  const warnings: MealPlanIssue[] = [];
  const dayTotals: Nutrients[] = [];
  const profileSlots = SLOTS_FOR_MEALS[profile.mealsPerDay];
  const mustFill =
    profile.constraintTags.includes('no_fasting') ||
    profile.constraintTags.includes('hypoglycaemia_caution');
  const lowSalt = profile.restrictions.includes('low_salt');
  const recipeUses = new Map<string, number>();
  const flagged = new Set<string>();

  plan.days.forEach((day, d) => {
    const dayPath = `days.${d}`;
    const seenSlots = new Set<MealSlot>();
    const nutrients: Nutrients[] = [];

    day.meals.forEach((meal, m) => {
      const mealPath = `${dayPath}.meals.${m}`;
      if (seenSlots.has(meal.slot))
        errors.push({
          code: 'slot_duplicate',
          path: `${mealPath}.slot`,
          params: { slot: meal.slot },
        });
      seenSlots.add(meal.slot);
      if (!profileSlots.includes(meal.slot)) {
        warnings.push({
          code: 'slot_not_in_profile',
          path: `${mealPath}.slot`,
          params: { slot: meal.slot },
        });
      }
      if (meal.items.length === 0 && mustFill)
        errors.push({ code: 'slot_empty', path: mealPath, params: { slot: meal.slot } });
      if (meal.items.length > MEAL_PLAN_LIMITS.maxItemsPerMeal) {
        errors.push({
          code: 'meal_too_many_items',
          path: mealPath,
          params: { max: MEAL_PLAN_LIMITS.maxItemsPerMeal },
        });
      }

      meal.items.forEach((it, i) => {
        const path = `${mealPath}.items.${i}`;
        const item = library.get(it.itemId);
        if (!item) {
          errors.push({ code: 'item_unknown', path: `${path}.itemId` });
          return;
        }
        if (!(it.quantity > 0) || it.quantity > MAX_QUANTITY) {
          errors.push({
            code: 'quantity_invalid',
            path: `${path}.quantity`,
            params: { max: MAX_QUANTITY },
          });
          return;
        }
        if (!servingOf(item, it.servingKey)) {
          errors.push({
            code: 'serving_unknown',
            path: `${path}.servingKey`,
            params: { item: item.slug },
          });
          return;
        }
        const issues = itemIssues(item, profile);
        if (issues.safety.length) {
          errors.push({
            code: 'item_unsafe',
            path: `${path}.itemId`,
            params: { item: item.slug, reasons: safetyReasons(issues.safety) },
          });
        }
        for (const p of issues.preference) {
          const key = `${p.kind}|${item.id}`;
          if (flagged.has(key)) continue;
          flagged.add(key);
          if (p.kind === 'disliked')
            warnings.push({
              code: 'item_disliked',
              path: `${path}.itemId`,
              params: { item: item.slug },
            });
          else
            warnings.push({
              code: 'over_budget',
              path: `${path}.itemId`,
              params: { item: item.slug, costTier: p.costTier, maxCostTier: p.maxCostTier },
            });
        }
        if (item.kind === 'recipe' && item.role !== 'staple' && item.role !== 'side') {
          recipeUses.set(
            `${item.id}|${meal.slot}`,
            (recipeUses.get(`${item.id}|${meal.slot}`) ?? 0) + 1,
          );
        }
        nutrients.push(plannedItem(item, it.quantity, it.servingKey).nutrients);
      });
    });

    if (mustFill) {
      for (const slot of profileSlots) {
        if (!seenSlots.has(slot))
          errors.push({ code: 'slot_empty', path: `${dayPath}.meals`, params: { slot } });
      }
    } else {
      for (const slot of profileSlots) {
        if (!seenSlots.has(slot))
          warnings.push({ code: 'slot_missing', path: `${dayPath}.meals`, params: { slot } });
      }
    }

    const totals = roundNutrients(sumNutrients(nutrients));
    dayTotals.push(totals);
    const floor = targets.kcalRange.min * (1 - MEAL_PLAN_LIMITS.floorTolerance);
    if (totals.kcal < floor) {
      errors.push({
        code: 'day_below_floor',
        path: dayPath,
        params: { kcal: totals.kcal, floor: Math.round(floor) },
      });
    } else if (
      Math.abs(totals.kcal - targets.kcal) >
      targets.kcal * MEAL_PLAN_LIMITS.kcalTolerance
    ) {
      warnings.push({
        code: 'day_kcal_off_target',
        path: dayPath,
        params: { kcal: totals.kcal, target: targets.kcal },
      });
    }
    if (totals.proteinG < targets.proteinG * MEAL_PLAN_LIMITS.proteinMinShare) {
      warnings.push({
        code: 'protein_below_target',
        path: dayPath,
        params: { proteinG: totals.proteinG, target: targets.proteinG },
      });
    }
    if (totals.fibreG < targets.fibreG * MEAL_PLAN_LIMITS.fibreMinShare) {
      warnings.push({
        code: 'fibre_below_target',
        path: dayPath,
        params: { fibreG: totals.fibreG, target: targets.fibreG },
      });
    }
    const sodiumMax = lowSalt ? MEAL_PLAN_LIMITS.sodiumMaxMgLowSalt : MEAL_PLAN_LIMITS.sodiumMaxMg;
    if (totals.sodiumMg > sodiumMax) {
      warnings.push({
        code: 'sodium_high',
        path: dayPath,
        params: { sodiumMg: totals.sodiumMg, max: sodiumMax },
      });
    }
  });

  for (const [key, count] of recipeUses) {
    if (count > MEAL_PLAN_LIMITS.maxRecipeRepeatsPerWeek) {
      const [id = '', slot = ''] = key.split('|');
      warnings.push({
        code: 'recipe_repeated',
        path: 'days',
        params: { item: library.get(id)?.slug ?? id, slot, count },
      });
    }
  }

  return {
    validatorVersion: MEAL_VALIDATOR_VERSION,
    valid: errors.length === 0,
    errors,
    warnings,
    dayTotals,
  };
}
