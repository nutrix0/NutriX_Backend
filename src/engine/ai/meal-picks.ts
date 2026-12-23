import { fitsSlot, pickKey, varietyApplies } from '../nutrition/planner.js';
import type { LibraryItem } from '../nutrition/types.js';
import type { MealSlot } from '../nutrition/vocab.js';

/**
 * Checks a model's meal-plan draft (dish codes per day and meal) against the catalogue it was
 * given, and turns the usable part into planner picks. Pure: the planner then applies safety
 * filters, variety rules and portion fitting, so nothing here is trusted beyond "preference".
 */

export interface MealDraft {
  days: { day: number; meals: { slot: string; items: string[] }[] }[];
}

export const MEAL_PICK_ISSUES = [
  'day_missing',
  'day_invalid',
  'slot_missing',
  'slot_invalid',
  'meal_empty',
  'meal_too_many_items',
  'item_unknown',
  'item_wrong_slot',
  'item_repeated_in_day',
  'dish_on_consecutive_days',
  'dish_too_often',
] as const;
export type MealPickIssueCode = (typeof MEAL_PICK_ISSUES)[number];

export interface MealPickIssue {
  code: MealPickIssueCode;
  /** 1-based day number as the model sees it. */
  day?: number;
  slot?: string;
  /** The catalogue code the model wrote. */
  item?: string;
}

/** Upper bound on dishes the model may pick for one meal (the planner adds sides and top-ups). */
export const MAX_PICKS_PER_MEAL = 4;
/** Same dish at most this many times in one slot per week (mirrors the planner's variety rule). */
export const MAX_DISH_PER_SLOT_PER_WEEK = 2;

export interface MealPickCheck {
  issues: MealPickIssue[];
  /** Valid picks as planner input: `pickKey(localDate, slot)` → item ids. */
  picks: Record<string, string[]>;
  /** Number of valid picks. */
  pickCount: number;
}

export function checkMealDraft(
  draft: MealDraft,
  input: {
    /** Code → item, exactly the catalogue sent to the model. */
    catalogue: ReadonlyMap<string, LibraryItem>;
    /** The 7 local dates of the week, day 1 first. */
    dates: readonly string[];
    slots: readonly MealSlot[];
  },
): MealPickCheck {
  const issues: MealPickIssue[] = [];
  const picks: Record<string, string[]> = {};
  let pickCount = 0;
  const seenDays = new Set<number>();
  /** item id → day numbers it appears on (variety-relevant dishes only). */
  const dishDays = new Map<string, Set<number>>();
  /** `${itemId}|${slot}` → count. */
  const dishSlot = new Map<string, number>();

  for (const day of draft.days) {
    if (!Number.isInteger(day.day) || day.day < 1 || day.day > input.dates.length) {
      issues.push({ code: 'day_invalid', day: day.day });
      continue;
    }
    if (seenDays.has(day.day)) {
      issues.push({ code: 'day_invalid', day: day.day });
      continue;
    }
    seenDays.add(day.day);
    const localDate = input.dates[day.day - 1] ?? '';
    const seenSlots = new Set<string>();
    const usedToday = new Set<string>();

    for (const meal of day.meals) {
      const slot = meal.slot as MealSlot;
      if (!input.slots.includes(slot) || seenSlots.has(slot)) {
        issues.push({ code: 'slot_invalid', day: day.day, slot: meal.slot });
        continue;
      }
      seenSlots.add(slot);
      if (meal.items.length === 0) {
        issues.push({ code: 'meal_empty', day: day.day, slot });
        continue;
      }
      if (meal.items.length > MAX_PICKS_PER_MEAL) {
        issues.push({ code: 'meal_too_many_items', day: day.day, slot });
      }
      const ids: string[] = [];
      for (const code of meal.items.slice(0, MAX_PICKS_PER_MEAL)) {
        const item = input.catalogue.get(code);
        if (!item) {
          issues.push({ code: 'item_unknown', day: day.day, slot, item: code });
          continue;
        }
        if (!fitsSlot(item, slot)) {
          issues.push({ code: 'item_wrong_slot', day: day.day, slot, item: code });
          continue;
        }
        if (usedToday.has(item.id)) {
          issues.push({ code: 'item_repeated_in_day', day: day.day, slot, item: code });
          continue;
        }
        usedToday.add(item.id);
        if (varietyApplies(item)) {
          const days = dishDays.get(item.id) ?? new Set<number>();
          days.add(day.day);
          dishDays.set(item.id, days);
          const key = `${item.id}|${slot}`;
          const count = (dishSlot.get(key) ?? 0) + 1;
          dishSlot.set(key, count);
          if (count === MAX_DISH_PER_SLOT_PER_WEEK + 1) {
            issues.push({ code: 'dish_too_often', slot, item: code });
          }
        }
        ids.push(item.id);
      }
      if (ids.length) {
        picks[pickKey(localDate, slot)] = ids;
        pickCount += ids.length;
      }
    }
    for (const slot of input.slots) {
      if (!seenSlots.has(slot)) issues.push({ code: 'slot_missing', day: day.day, slot });
    }
  }

  for (let d = 1; d <= input.dates.length; d++) {
    if (!seenDays.has(d)) issues.push({ code: 'day_missing', day: d });
  }

  const codeOf = new Map<string, string>();
  for (const [code, item] of input.catalogue) codeOf.set(item.id, code);
  for (const [itemId, days] of [...dishDays].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const sorted = [...days].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1] ?? 0;
      const cur = sorted[i] ?? 0;
      if (cur - prev === 1) {
        issues.push({ code: 'dish_on_consecutive_days', day: cur, item: codeOf.get(itemId) ?? '' });
      }
    }
  }

  return { issues, picks, pickCount };
}

/** Share of the model's valid picks that ended up in the final plan (0–1). */
export function pickAdherence(
  picks: Readonly<Record<string, readonly string[]>>,
  plan: {
    days: readonly {
      localDate: string;
      meals: readonly { slot: MealSlot; items: readonly { itemId: string }[] }[];
    }[];
  },
): number {
  let total = 0;
  let kept = 0;
  for (const day of plan.days) {
    for (const meal of day.meals) {
      const wanted = picks[pickKey(day.localDate, meal.slot)];
      if (!wanted) continue;
      const have = new Set(meal.items.map((i) => i.itemId));
      total += wanted.length;
      kept += wanted.filter((id) => have.has(id)).length;
    }
  }
  return total === 0 ? 0 : Math.round((kept / total) * 100) / 100;
}
