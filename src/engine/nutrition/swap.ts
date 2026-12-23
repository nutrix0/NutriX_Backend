/**
 * Deterministic meal swaps: alternatives with similar energy and protein (no AI call).
 */
import { defaultServing, itemIssues } from './eligibility.js';
import { forGrams } from './nutrients.js';
import {
  finishDay,
  finishMeal,
  fitsSlot,
  MAX_QUANTITY,
  plannedItem,
  planRoles,
  servingOf,
  type MealPlanBody,
  type PlannedItem,
  type PlannedMeal,
} from './planner.js';
import type { DietProfile, LibraryItem, NutritionTargets } from './types.js';
import type { MealSlot } from './vocab.js';

/** Quarter steps for swaps and manual portions, so alternatives can match closely. */
export const SWAP_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3] as const;

/** Accepted deviation from the original item. */
export const SWAP_TOLERANCE = { kcalPct: 10, proteinPct: 10, proteinG: 5 } as const;

export interface SwapCandidate {
  item: LibraryItem;
  planned: PlannedItem;
  kcalDeltaPct: number;
  proteinDeltaG: number;
  /** Lower is closer. */
  distance: number;
}

export interface SwapOptions {
  profile: DietProfile;
  slot: MealSlot;
  library: readonly LibraryItem[];
  /** Items already in the meal (excluded). */
  excludeIds?: readonly string[];
  limit?: number;
}

/**
 * Alternatives for `original` in `slot`: same role, safe for the user, not disliked, fitted to
 * within ±10% of its energy and protein (±10% or ±5 g, whichever is looser).
 * Ranked by macro distance, then cuisine preference, then slug.
 */
export function mealSwapCandidates(
  original: PlannedItem,
  originalItem: LibraryItem,
  opts: SwapOptions,
): SwapCandidate[] {
  const roles = planRoles(originalItem);
  const exclude = new Set([original.itemId, ...(opts.excludeIds ?? [])]);
  const target = original.nutrients;
  const proteinTol = Math.max(
    (target.proteinG * SWAP_TOLERANCE.proteinPct) / 100,
    SWAP_TOLERANCE.proteinG,
  );
  const out: SwapCandidate[] = [];

  for (const item of opts.library) {
    if (exclude.has(item.id)) continue;
    if (!planRoles(item).some((r) => roles.includes(r)) || !fitsSlot(item, opts.slot)) continue;
    const issues = itemIssues(item, opts.profile);
    if (issues.safety.length || issues.preference.some((p) => p.kind === 'disliked')) continue;

    const serving = defaultServing(item);
    const per = forGrams(item.per100g, serving.grams);
    if (per.kcal <= 0) continue;
    let best: SwapCandidate | undefined;
    for (const q of SWAP_STEPS) {
      const kcal = per.kcal * q;
      const protein = per.proteinG * q;
      const kcalDeltaPct = target.kcal > 0 ? ((kcal - target.kcal) / target.kcal) * 100 : 0;
      const proteinDeltaG = protein - target.proteinG;
      if (Math.abs(kcalDeltaPct) > SWAP_TOLERANCE.kcalPct || Math.abs(proteinDeltaG) > proteinTol)
        continue;
      const distance =
        Math.abs(kcalDeltaPct) / 100 +
        Math.abs(proteinDeltaG) / Math.max(target.proteinG, 5) +
        (0.5 * Math.abs(per.carbsG * q - target.carbsG)) / Math.max(target.carbsG, 10) +
        (0.5 * Math.abs(per.fatG * q - target.fatG)) / Math.max(target.fatG, 5);
      if (!best || distance < best.distance) {
        best = {
          item,
          planned: plannedItem(item, q, serving.key),
          kcalDeltaPct: Math.round(kcalDeltaPct * 10) / 10,
          proteinDeltaG: Math.round(proteinDeltaG * 10) / 10,
          distance,
        };
      }
    }
    if (best) out.push(best);
  }

  const cuisines = opts.profile.cuisines;
  const prefers = (i: LibraryItem) =>
    i.kind === 'recipe' && cuisines.length > 0 && i.cuisines.some((c) => cuisines.includes(c))
      ? 1
      : 0;
  out.sort(
    (a, b) =>
      Math.round(a.distance * 100) - Math.round(b.distance * 100) ||
      prefers(b.item) - prefers(a.item) ||
      (a.item.slug < b.item.slug ? -1 : a.item.slug > b.item.slug ? 1 : 0),
  );
  return out.slice(0, opts.limit ?? 10);
}

export class PlanEditError extends Error {}

function locate(plan: MealPlanBody, localDate: string, slot: MealSlot) {
  const dayIndex = plan.days.findIndex((d) => d.localDate === localDate);
  const day = plan.days[dayIndex];
  const mealIndex = day ? day.meals.findIndex((m) => m.slot === slot) : -1;
  const meal = day?.meals[mealIndex];
  if (!day || !meal) throw new PlanEditError(`No ${slot} on ${localDate}`);
  return { dayIndex, day, mealIndex, meal };
}

function replaceMeal(
  plan: MealPlanBody,
  localDate: string,
  slot: MealSlot,
  update: (meal: PlannedMeal) => PlannedMeal,
  targets: Pick<NutritionTargets, 'kcal' | 'proteinG'>,
): MealPlanBody {
  const { dayIndex, day, mealIndex, meal } = locate(plan, localDate, slot);
  const meals = day.meals.map((m, i) => (i === mealIndex ? update(meal) : m));
  const days = plan.days.map((d, i) => (i === dayIndex ? finishDay({ ...d, meals }, targets) : d));
  return { ...plan, days };
}

/** Replaces item `itemIndex` of a meal; meal and day totals are recomputed. */
export function applyMealSwap(
  plan: MealPlanBody,
  at: { localDate: string; slot: MealSlot; itemIndex: number },
  replacement: PlannedItem,
  targets: Pick<NutritionTargets, 'kcal' | 'proteinG'>,
): MealPlanBody {
  return replaceMeal(
    plan,
    at.localDate,
    at.slot,
    (meal) => {
      if (!meal.items[at.itemIndex])
        throw new PlanEditError(`No item ${at.itemIndex} in ${at.slot}`);
      return finishMeal(
        meal.slot,
        meal.targetKcal,
        meal.items.map((it, i) => (i === at.itemIndex ? replacement : it)),
      );
    },
    targets,
  );
}

/** Changes the portion of one item (quantity of a serving); totals are recomputed. */
export function rescaleMealItem(
  plan: MealPlanBody,
  at: { localDate: string; slot: MealSlot; itemIndex: number },
  change: { quantity: number; servingKey?: string },
  library: ReadonlyMap<string, LibraryItem>,
  targets: Pick<NutritionTargets, 'kcal' | 'proteinG'>,
): MealPlanBody {
  if (!(change.quantity > 0) || change.quantity > MAX_QUANTITY) {
    throw new PlanEditError(`Quantity must be between 0 and ${MAX_QUANTITY}`);
  }
  return replaceMeal(
    plan,
    at.localDate,
    at.slot,
    (meal) => {
      const current = meal.items[at.itemIndex];
      if (!current) throw new PlanEditError(`No item ${at.itemIndex} in ${at.slot}`);
      const item = library.get(current.itemId);
      if (!item) throw new PlanEditError(`Unknown item ${current.itemId}`);
      const servingKey = change.servingKey ?? current.servingKey;
      if (!servingOf(item, servingKey)) throw new PlanEditError(`Unknown serving ${servingKey}`);
      const items = meal.items.map((it, i) =>
        i === at.itemIndex ? plannedItem(item, change.quantity, servingKey) : it,
      );
      return finishMeal(meal.slot, meal.targetKcal, items);
    },
    targets,
  );
}
