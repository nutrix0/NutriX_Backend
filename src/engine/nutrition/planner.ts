/**
 * Deterministic weekly meal planner: the free-tier plan source and the fallback for AI plans.
 *
 * For each day and slot it picks dishes the user may eat (eligibility.ts), prefers their cuisines
 * and budget, keeps the week varied, and fits portions in half-serving steps to the slot's share of
 * the calorie target. A protein pass then adds a high-protein side when the day falls short.
 * Nothing here is random: tie-breaks use a hash of the seed, so the same input gives the same plan.
 */
import { addDays, weekdayOf } from '../workout/session.js';
import { defaultServing, itemIssues } from './eligibility.js';
import { forGrams, roundNutrients, sumNutrients, ZERO, type Nutrients } from './nutrients.js';
import type { DietProfile, LibraryItem, NutritionTargets, RecipeInfo, Serving } from './types.js';
import { SLOT_CALORIE_WEIGHT, SLOTS_FOR_MEALS, type MealSlot } from './vocab.js';

export const PLANNER_VERSION = '1.1.0';

/** Serving multipliers the planner uses. Swaps and manual edits may use quarter steps. */
export const PORTION_STEPS = [0.5, 1, 1.5, 2, 2.5, 3] as const;
export const MAX_QUANTITY = 10;
/** Most items in one meal (the validator enforces it too). */
export const MAX_ITEMS_PER_MEAL = 8;
/** Most portions of a staple (e.g. 4 rotis) the planner will serve in one meal. */
export const MAX_STAPLE_PORTIONS = 4;

export type PlanRole = RecipeInfo['role'];

export const MAIN_MEAL_SLOTS: readonly MealSlot[] = ['breakfast', 'lunch', 'dinner'];
export const SNACK_SLOTS: readonly MealSlot[] = ['mid_morning', 'evening_snack', 'bedtime'];

export interface PlannedItem {
  itemId: string;
  kind: 'food' | 'recipe';
  servingKey: string;
  quantity: number;
  grams: number;
  nutrients: Nutrients;
}

export interface PlannedMeal {
  slot: MealSlot;
  /** The slot's share of the day's calorie target. */
  targetKcal: number;
  items: PlannedItem[];
  totals: Nutrients;
}

export interface PlannedDay {
  localDate: string;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  training: boolean;
  meals: PlannedMeal[];
  totals: Nutrients;
  /** totals − target (negative = under). */
  delta: { kcal: number; proteinG: number };
}

export interface MealPlanBody {
  weekStart: string;
  days: PlannedDay[];
}

export const PLANNER_NOTES = [
  'slot_unfilled',
  'day_kcal_off_target',
  'protein_below_target',
  'variety_relaxed',
  'budget_relaxed',
  'dislikes_relaxed',
] as const;
export type PlannerNoteCode = (typeof PLANNER_NOTES)[number];

export interface PlannerNote {
  code: PlannerNoteCode;
  localDate?: string;
  slot?: MealSlot;
  params?: Record<string, number | string>;
}

export interface MealPlanResult extends MealPlanBody {
  plannerVersion: string;
  notes: PlannerNote[];
}

export interface PlannerInput {
  profile: DietProfile;
  targets: NutritionTargets;
  library: readonly LibraryItem[];
  /** Local date of the first day (usually a Monday). */
  weekStart: string;
  /** Stable per user and week, e.g. `${userId}:${weekStart}`. */
  seed: string;
  /** Weekdays (0 = Sunday) with a workout; snacks then prefer pre/post-workout dishes. */
  trainingWeekdays?: readonly number[];
  /**
   * Preferred item ids per meal, keyed by `pickKey(localDate, slot)` (e.g. chosen by the AI).
   * Picks only raise an item's score: safety filters, variety rules and portion fitting still
   * apply, so an unsafe or ill-fitting pick is never used.
   */
  picks?: Readonly<Record<string, readonly string[]>>;
}

/** Score bonus for a picked item; larger than every other scoring term combined. */
export const PICK_BOOST = 20;

export const pickKey = (localDate: string, slot: MealSlot) => `${localDate}|${slot}`;

// ---------------------------------------------------------------------------------------------
// Helpers shared with swap.ts and validator.ts
// ---------------------------------------------------------------------------------------------

/** FNV-1a hash → [0, 1). */
export function hashUnit(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x1_0000_0000;
}

/**
 * The roles an item can play in a meal. Recipes declare theirs; foods are only plannable when they
 * are eaten as they are (fruit, dairy, nuts, cooked eggs, drinks) — raw grains, pulses and meat
 * appear in plans only through recipes.
 */
export function planRoles(item: LibraryItem): readonly PlanRole[] {
  if (item.kind === 'recipe') return [item.role];
  if (item.flags.includes('raw_or_undercooked')) return [];
  switch (item.category) {
    case 'fruit':
      return ['snack', 'side'];
    case 'dairy':
      return ['side', 'snack'];
    case 'nut_seed':
      return ['snack'];
    case 'egg':
      return ['side'];
    case 'beverage':
      return ['drink'];
    default:
      return [];
  }
}

const isSnackSlot = (slot: MealSlot) => SNACK_SLOTS.includes(slot);
const isLunchDinner = (slot: MealSlot) => slot === 'lunch' || slot === 'dinner';

/** Whether an item may be served in a slot (snack slots are interchangeable, as are lunch and dinner). */
export function fitsSlot(item: LibraryItem, slot: MealSlot): boolean {
  if (item.kind === 'food') return planRoles(item).length > 0;
  return item.mealSlots.some(
    (s) =>
      s === slot ||
      (isSnackSlot(s) && isSnackSlot(slot)) ||
      (isLunchDinner(s) && isLunchDinner(slot)),
  );
}

export function servingOf(item: LibraryItem, key?: string): Serving | undefined {
  if (key === undefined) return defaultServing(item);
  if (key === '100g') return { key: '100g', label: { en: '100 g', hi: '100 ग्राम' }, grams: 100 };
  return item.servings.find((s) => s.key === key);
}

/** A plan item for `quantity` servings (default serving unless `servingKey` given). */
export function plannedItem(item: LibraryItem, quantity: number, servingKey?: string): PlannedItem {
  const serving = servingOf(item, servingKey) ?? defaultServing(item);
  const grams = Math.round(serving.grams * quantity);
  return {
    itemId: item.id,
    kind: item.kind,
    servingKey: serving.key,
    quantity,
    grams,
    nutrients: roundNutrients(forGrams(item.per100g, serving.grams * quantity)),
  };
}

export const totalsOf = (items: readonly { nutrients: Nutrients }[]): Nutrients =>
  roundNutrients(sumNutrients(items.map((i) => i.nutrients)));

/** Calorie target per slot in use, from SLOT_CALORIE_WEIGHT normalised over those slots. */
export function slotTargets(
  targetKcal: number,
  slots: readonly MealSlot[],
): Record<string, number> {
  const weight = slots.reduce((s, slot) => s + SLOT_CALORIE_WEIGHT[slot], 0);
  return Object.fromEntries(
    slots.map((s) => [s, Math.round((targetKcal * SLOT_CALORIE_WEIGHT[s]) / weight)]),
  );
}

export function finishMeal(slot: MealSlot, targetKcal: number, items: PlannedItem[]): PlannedMeal {
  return { slot, targetKcal, items, totals: items.length ? totalsOf(items) : { ...ZERO } };
}

export function finishDay(
  day: Pick<PlannedDay, 'localDate' | 'weekday' | 'training' | 'meals'>,
  targets: Pick<NutritionTargets, 'kcal' | 'proteinG'>,
): PlannedDay {
  const totals = totalsOf(day.meals.map((m) => ({ nutrients: m.totals })));
  return {
    ...day,
    totals,
    delta: {
      kcal: Math.round(totals.kcal - targets.kcal),
      proteinG: Math.round((totals.proteinG - targets.proteinG) * 10) / 10,
    },
  };
}

const kcalPerServing = (item: LibraryItem) =>
  forGrams(item.per100g, defaultServing(item).grams).kcal;
const proteinPerServing = (item: LibraryItem) =>
  forGrams(item.per100g, defaultServing(item).grams).proteinG;

/** Protein energy share of an item (0–1). */
export const proteinDensity = (item: LibraryItem): number =>
  item.per100g.kcal > 0 ? (item.per100g.proteinG * 4) / item.per100g.kcal : 0;

/** Closest step to `ideal`, within the steps given. */
function nearestStep(ideal: number, steps: readonly number[] = PORTION_STEPS): number {
  let best = steps[0] ?? 1;
  for (const s of steps) if (Math.abs(s - ideal) < Math.abs(best - ideal)) best = s;
  return best;
}

// ---------------------------------------------------------------------------------------------
// Candidate selection
// ---------------------------------------------------------------------------------------------

/** Relaxation levels, tried in order until a slot can be filled. */
const TIERS = [
  { variety: true, budget: true, dislikes: true },
  { variety: false, budget: true, dislikes: true },
  { variety: false, budget: false, dislikes: true },
  { variety: false, budget: false, dislikes: false },
] as const;
type Tier = (typeof TIERS)[number];

interface Usage {
  /** recipe id → slot → times used this week. */
  perSlot: Map<string, Map<MealSlot, number>>;
  /** recipe id → day indexes used. */
  days: Map<string, Set<number>>;
}

/** Staples (roti, rice), sides and plain foods are everyday items; variety rules apply to dishes. */
export const varietyApplies = (item: LibraryItem) =>
  item.kind === 'recipe' &&
  (item.role === 'main' || item.role === 'complete' || item.role === 'snack');

interface Candidate {
  item: LibraryItem;
  preference: { disliked: boolean; overBudget: boolean };
}

class Selector {
  private readonly safe: Candidate[];

  constructor(
    library: readonly LibraryItem[],
    private readonly input: PlannerInput,
    private readonly usage: Usage,
    private readonly notes: PlannerNote[],
  ) {
    this.safe = [...library]
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      .flatMap((item) => {
        const issues = itemIssues(item, input.profile);
        if (issues.safety.length) return [];
        return [
          {
            item,
            preference: {
              disliked: issues.preference.some((p) => p.kind === 'disliked'),
              overBudget: issues.preference.some((p) => p.kind === 'over_budget'),
            },
          },
        ];
      });
  }

  /** Whether a pick (e.g. from the AI layer) asked for this item in this meal. */
  isPicked(localDate: string, slot: MealSlot, itemId: string): boolean {
    return this.input.picks?.[pickKey(localDate, slot)]?.includes(itemId) ?? false;
  }

  /** All safe items (preferences not applied), for protein and carb top-ups. */
  get all(): readonly Candidate[] {
    return this.safe;
  }

  private allowed(
    c: Candidate,
    tier: Tier,
    dayIndex: number,
    slot: MealSlot,
    used: ReadonlySet<string>,
  ): boolean {
    if (used.has(c.item.id)) return false;
    if (tier.dislikes && c.preference.disliked) return false;
    if (tier.budget && c.preference.overBudget) return false;
    if (tier.variety && varietyApplies(c.item)) {
      const days = this.usage.days.get(c.item.id);
      if (days && (days.has(dayIndex) || days.has(dayIndex - 1) || days.has(dayIndex + 1)))
        return false;
      if ((this.usage.perSlot.get(c.item.id)?.get(slot) ?? 0) >= 2) return false;
    } else if (varietyApplies(c.item) && this.usage.days.get(c.item.id)?.has(dayIndex)) {
      // Even when relaxed, never the same dish twice in one day.
      return false;
    }
    return true;
  }

  score(item: LibraryItem, localDate: string, slot: MealSlot, training: boolean): number {
    let score = hashUnit(`${this.input.seed}|${localDate}|${slot}|${item.slug}`) * 2;
    if (this.input.picks?.[pickKey(localDate, slot)]?.includes(item.id)) score += PICK_BOOST;
    const cuisines = this.input.profile.cuisines;
    if (item.kind === 'recipe') {
      if (cuisines.length && item.cuisines.some((c) => cuisines.includes(c))) score += 3;
      if (
        training &&
        isSnackSlot(slot) &&
        item.tags.some((t) => t === 'pre_workout' || t === 'post_workout')
      ) {
        score += 1.5;
      }
      if (item.tags.includes('high_protein')) score += 0.5;
    }
    // Salty dishes are chosen less often (more strongly for low-salt diets).
    const lowSalt = this.input.profile.restrictions.includes('low_salt');
    score -= Math.min(4, sodiumPerKcal(item)) * (lowSalt ? 1.2 : 0.6);
    return score;
  }

  /**
   * Best item for the slot whose roles intersect `roles`, relaxing variety → budget → dislikes
   * as needed (and noting it). Returns undefined only when no safe item fits at all.
   */
  pick(
    roles: readonly PlanRole[],
    ctx: {
      dayIndex: number;
      localDate: string;
      slot: MealSlot;
      training: boolean;
      used: ReadonlySet<string>;
    },
    filter: (item: LibraryItem) => boolean = () => true,
  ): LibraryItem | undefined {
    const pool = this.safe.filter(
      (c) =>
        planRoles(c.item).some((r) => roles.includes(r)) &&
        fitsSlot(c.item, ctx.slot) &&
        filter(c.item),
    );
    for (const [level, tier] of TIERS.entries()) {
      let best: LibraryItem | undefined;
      let bestScore = -Infinity;
      for (const c of pool) {
        if (!this.allowed(c, tier, ctx.dayIndex, ctx.slot, ctx.used)) continue;
        const s = this.score(c.item, ctx.localDate, ctx.slot, ctx.training);
        if (s > bestScore) {
          best = c.item;
          bestScore = s;
        }
      }
      if (best) {
        if (level > 0) {
          const code: PlannerNoteCode =
            level === 1 ? 'variety_relaxed' : level === 2 ? 'budget_relaxed' : 'dislikes_relaxed';
          this.notes.push({ code, localDate: ctx.localDate, slot: ctx.slot });
        }
        return best;
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Portion fitting
// ---------------------------------------------------------------------------------------------

/** One item: the step closest to the target. */
function fitOne(item: LibraryItem, targetKcal: number): number {
  const per = kcalPerServing(item);
  return per > 0 ? nearestStep(targetKcal / per) : 1;
}

/** Main + staple: grid search for the pair closest to the target, preferring balanced portions. */
function fitPair(main: LibraryItem, staple: LibraryItem, targetKcal: number): [number, number] {
  const a = kcalPerServing(main);
  const b = kcalPerServing(staple);
  let best: [number, number] = [1, 1];
  let bestCost = Infinity;
  for (const qa of PORTION_STEPS) {
    for (const qb of PORTION_STEPS) {
      const kcal = qa * a + qb * b;
      const cost = Math.abs(kcal - targetKcal) / Math.max(targetKcal, 1) + 0.02 * Math.abs(qa - qb);
      if (cost < bestCost) {
        bestCost = cost;
        best = [qa, qb];
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// The planner
// ---------------------------------------------------------------------------------------------

interface SlotContext {
  dayIndex: number;
  localDate: string;
  slot: MealSlot;
  training: boolean;
  used: Set<string>;
}

function buildMeal(
  selector: Selector,
  ctx: SlotContext,
  targetKcal: number,
  notes: PlannerNote[],
): PlannedItem[] {
  const { slot } = ctx;
  const items: PlannedItem[] = [];
  const take = (item: LibraryItem, quantity: number) => {
    items.push(plannedItem(item, quantity));
    ctx.used.add(item.id);
  };

  if (isLunchDinner(slot)) {
    const main = selector.pick(['main'], ctx);
    const staple = main ? selector.pick(['staple'], ctx) : undefined;
    const complete = selector.pick(['complete'], ctx);
    // Thalis (main + staple) most days; a complete dish (khichdi, biryani…) when it scores higher.
    const useComplete =
      complete !== undefined &&
      (!main ||
        !staple ||
        selector.score(complete, ctx.localDate, slot, ctx.training) >
          selector.score(main, ctx.localDate, slot, ctx.training) + 1);
    if (useComplete) {
      const side = selector.pick(
        ['side'],
        ctx,
        (i) => i.id !== complete.id && kcalPerServing(i) <= targetKcal * 0.3,
      );
      const sideKcal = side ? kcalPerServing(side) : 0;
      take(complete, fitOne(complete, targetKcal - sideKcal));
      if (side) take(side, 1);
    } else if (main && staple) {
      const side = selector.pick(['side'], ctx, (i) => kcalPerServing(i) <= targetKcal * 0.25);
      const sideKcal = side ? kcalPerServing(side) : 0;
      const [qm, qs] = fitPair(main, staple, targetKcal - sideKcal);
      take(main, qm);
      take(staple, qs);
      if (side) take(side, 1);
    } else if (main) {
      take(main, fitOne(main, targetKcal));
    }
  } else if (slot === 'breakfast') {
    const primary = selector.pick(['complete', 'snack'], ctx, (i) => i.kind === 'recipe');
    if (primary) {
      const side = selector.pick(['side'], ctx, (i) => kcalPerServing(i) <= targetKcal * 0.35);
      const sideKcal = side ? kcalPerServing(side) : 0;
      take(primary, fitOne(primary, targetKcal - sideKcal));
      if (side) take(side, 1);
    } else {
      // No breakfast dish fits: fruit and dairy/nuts instead.
      const a = selector.pick(['snack', 'side'], ctx);
      if (a) {
        const b = selector.pick(['snack', 'side', 'drink'], ctx);
        const bKcal = b ? kcalPerServing(b) : 0;
        take(a, fitOne(a, targetKcal - bKcal));
        if (b) take(b, 1);
      }
    }
  } else {
    const snack = selector.pick(['snack', 'drink'], ctx);
    if (snack) take(snack, fitOne(snack, targetKcal));
  }

  if (!items.length) notes.push({ code: 'slot_unfilled', localDate: ctx.localDate, slot });
  return items;
}

/** Carbohydrate floor per main meal for `no_fasting` / `hypoglycaemia_caution` (grams). */
export const MIN_MAIN_MEAL_CARBS_G = 15;

/** Builds a 7-day meal plan. */
export function buildMealPlan(input: PlannerInput): MealPlanResult {
  const { profile, targets } = input;
  const notes: PlannerNote[] = [];
  const usage: Usage = { perSlot: new Map(), days: new Map() };
  const selector = new Selector(input.library, input, usage, notes);
  const slots = SLOTS_FOR_MEALS[profile.mealsPerDay];
  const perSlot = slotTargets(targets.kcal, slots);
  const carbFloor =
    profile.constraintTags.includes('no_fasting') ||
    profile.constraintTags.includes('hypoglycaemia_caution');
  const training = new Set(input.trainingWeekdays ?? []);
  const byId = new Map(input.library.map((i) => [i.id, i]));

  const days: PlannedDay[] = [];
  for (let d = 0; d < 7; d++) {
    const localDate = addDays(input.weekStart, d);
    const weekday = weekdayOf(localDate);
    const isTraining = training.has(weekday);
    const used = new Set<string>();
    let meals: PlannedMeal[] = slots.map((slot) => {
      const target = perSlot[slot] ?? 0;
      const items = buildMeal(
        selector,
        { dayIndex: d, localDate, slot, training: isTraining, used },
        target,
        notes,
      );
      for (const it of items) {
        const item = byId.get(it.itemId);
        if (!item || !varietyApplies(item)) continue;
        const slotUse = usage.perSlot.get(it.itemId) ?? new Map<MealSlot, number>();
        slotUse.set(slot, (slotUse.get(slot) ?? 0) + 1);
        usage.perSlot.set(it.itemId, slotUse);
        const dayUse = usage.days.get(it.itemId) ?? new Set<number>();
        dayUse.add(d);
        usage.days.set(it.itemId, dayUse);
      }
      return finishMeal(slot, target, items);
    });

    if (carbFloor)
      meals = meals.map((m) => ensureCarbs(m, selector, { dayIndex: d, localDate, used }));
    meals = topUpProtein(meals, selector, byId, targets, {
      dayIndex: d,
      localDate,
      used,
      training: isTraining,
    });
    meals = balanceKcal(meals, byId, targets.kcal);
    meals = addSidesIfShort(meals, selector, byId, targets.kcal, {
      dayIndex: d,
      localDate,
      used,
      training: isTraining,
    });
    meals = reduceSodium(meals, selector, byId, sodiumLimit(profile), {
      dayIndex: d,
      localDate,
      used,
      training: isTraining,
    });
    meals = balanceKcal(meals, byId, targets.kcal);

    const day = finishDay({ localDate, weekday, training: isTraining, meals }, targets);
    if (Math.abs(day.totals.kcal - targets.kcal) > targets.kcal * 0.1) {
      notes.push({
        code: 'day_kcal_off_target',
        localDate,
        params: { kcal: day.totals.kcal, target: targets.kcal },
      });
    }
    if (day.totals.proteinG < targets.proteinG * 0.9) {
      notes.push({
        code: 'protein_below_target',
        localDate,
        params: { proteinG: day.totals.proteinG, target: targets.proteinG },
      });
    }
    days.push(day);
  }

  return {
    plannerVersion: PLANNER_VERSION,
    weekStart: input.weekStart,
    days,
    notes: dedupeNotes(notes),
  };
}

/** Sodium (mg) per kcal of an item; plain foods with almost no energy count as 20 kcal per 100 g. */
export function sodiumPerKcal(item: LibraryItem): number {
  return item.per100g.sodiumMg / Math.max(item.per100g.kcal, 20);
}

/** Daily sodium the planner aims to stay under (the validator warns above the same limits). */
export const sodiumLimit = (profile: PlannerInput['profile']): number =>
  profile.restrictions.includes('low_salt') ? 2000 : 2300;

/**
 * While the day is over the sodium limit, replace the saltiest dish with a less salty one of the
 * same role in the same meal, portioned to the same energy. At most four swaps per day.
 */
function reduceSodium(
  meals: PlannedMeal[],
  selector: Selector,
  byId: ReadonlyMap<string, LibraryItem>,
  limitMg: number,
  ctx: { dayIndex: number; localDate: string; used: Set<string>; training: boolean },
): PlannedMeal[] {
  let out = meals;
  const tried = new Set<string>();
  for (let pass = 0; pass < 4; pass++) {
    const sodium = out.reduce((s, m) => s + m.totals.sodiumMg, 0);
    if (sodium <= limitMg) break;
    // Saltiest item first, but items asked for by picks only after every other item.
    let worst:
      { mealIndex: number; itemIndex: number; sodium: number; picked: boolean } | undefined;
    out.forEach((m, mi) => {
      m.items.forEach((it, ii) => {
        const key = `${mi}:${ii}:${it.itemId}`;
        if (tried.has(key)) return;
        const picked = selector.isPicked(ctx.localDate, m.slot, it.itemId);
        const better =
          !worst ||
          (worst.picked && !picked) ||
          (worst.picked === picked && it.nutrients.sodiumMg > worst.sodium);
        if (better) worst = { mealIndex: mi, itemIndex: ii, sodium: it.nutrients.sodiumMg, picked };
      });
    });
    if (!worst) break;
    const meal = out[worst.mealIndex];
    const current = meal?.items[worst.itemIndex];
    const original = current ? byId.get(current.itemId) : undefined;
    if (!meal || !current || !original) break;
    tried.add(`${worst.mealIndex}:${worst.itemIndex}:${current.itemId}`);
    const density = sodiumPerKcal(original);
    const replacement = selector.pick(
      planRoles(original),
      { ...ctx, slot: meal.slot },
      (i) => i.id !== original.id && sodiumPerKcal(i) < density * 0.6,
    );
    if (!replacement) continue;
    ctx.used.add(replacement.id);
    const swapped = plannedItem(replacement, fitOne(replacement, current.nutrients.kcal));
    // Keep the day's energy: only accept a portion close to the original's.
    if (
      Math.abs(swapped.nutrients.kcal - current.nutrients.kcal) >
      Math.max(40, current.nutrients.kcal * 0.15)
    ) {
      ctx.used.delete(replacement.id);
      continue;
    }
    const items = meal.items.map((it, i) => (i === worst?.itemIndex ? swapped : it));
    out = out.map((m, i) => (i === worst?.mealIndex ? rebuild(m, items) : m));
  }
  return out;
}

function dedupeNotes(notes: PlannerNote[]): PlannerNote[] {
  const seen = new Set<string>();
  return notes.filter((n) => {
    const key = `${n.code}|${n.localDate ?? ''}|${n.slot ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function rebuild(meal: PlannedMeal, items: PlannedItem[]): PlannedMeal {
  return finishMeal(meal.slot, meal.targetKcal, items);
}

/** Main meals get at least 15 g carbohydrate (no fasting / hypoglycaemia caution). */
function ensureCarbs(
  meal: PlannedMeal,
  selector: Selector,
  ctx: { dayIndex: number; localDate: string; used: Set<string> },
): PlannedMeal {
  if (!MAIN_MEAL_SLOTS.includes(meal.slot) || meal.totals.carbsG >= MIN_MAIN_MEAL_CARBS_G)
    return meal;
  const roles: PlanRole[] = meal.slot === 'breakfast' ? ['snack', 'side'] : ['staple', 'side'];
  const carb = selector.pick(
    roles,
    { ...ctx, slot: meal.slot, training: false },
    (i) => i.per100g.kcal > 0 && (i.per100g.carbsG * 4) / i.per100g.kcal >= 0.4,
  );
  if (!carb) return meal;
  const per = forGrams(carb.per100g, defaultServing(carb).grams).carbsG;
  const quantity = nearestStep(
    Math.max(0.5, (MIN_MAIN_MEAL_CARBS_G - meal.totals.carbsG) / Math.max(per, 1)),
  );
  ctx.used.add(carb.id);
  return rebuild(meal, [...meal.items, plannedItem(carb, Math.max(quantity, 0.5))]);
}

/**
 * When the day is below 90% of the protein target, add (or enlarge) a high-protein side at lunch,
 * dinner or breakfast — up to three passes.
 */
function topUpProtein(
  meals: PlannedMeal[],
  selector: Selector,
  byId: ReadonlyMap<string, LibraryItem>,
  targets: NutritionTargets,
  ctx: { dayIndex: number; localDate: string; used: Set<string>; training: boolean },
): PlannedMeal[] {
  let out = meals;
  const order: MealSlot[] = ['lunch', 'dinner', 'breakfast', 'evening_snack'];
  for (let pass = 0; pass < 3; pass++) {
    const protein = out.reduce((s, m) => s + m.totals.proteinG, 0);
    const deficit = targets.proteinG * 0.9 - protein;
    if (deficit <= 0) break;
    const mealIndex = out.findIndex(
      (m) => m.slot === order[pass % order.length] && m.items.length > 0,
    );
    const index = mealIndex >= 0 ? mealIndex : out.findIndex((m) => m.items.length > 0);
    const meal = out[index];
    if (!meal) break;

    // Prefer enlarging a protein-rich item already in the meal.
    const existing = meal.items.findIndex((it) => {
      const item = byId.get(it.itemId);
      return item !== undefined && proteinDensity(item) >= 0.2 && it.quantity < 2;
    });
    let items: PlannedItem[];
    if (existing >= 0) {
      const cur = meal.items[existing];
      const item = cur ? byId.get(cur.itemId) : undefined;
      if (!cur || !item) break;
      const add = nearestStep(deficit / Math.max(proteinPerServing(item), 1), [0.5, 1]);
      items = meal.items.map((it, i) =>
        i === existing ? plannedItem(item, Math.min(it.quantity + add, 3)) : it,
      );
    } else {
      const roles: PlanRole[] = meal.slot === 'evening_snack' ? ['snack', 'side'] : ['side'];
      const protein = selector.pick(
        roles,
        { ...ctx, slot: meal.slot },
        (i) => proteinDensity(i) >= 0.25 && proteinPerServing(i) >= 3,
      );
      if (!protein) continue;
      ctx.used.add(protein.id);
      const quantity = nearestStep(
        deficit / Math.max(proteinPerServing(protein), 1),
        [0.5, 1, 1.5, 2],
      );
      items = [...meal.items, plannedItem(protein, quantity)];
    }
    out = out.map((m, i) => (i === index ? rebuild(m, items) : m));
  }
  return out;
}

/**
 * When portions alone can't reach 90% of the calorie target (few meals, high target), add a side or
 * snack to the largest meals, then rebalance.
 */
function addSidesIfShort(
  meals: PlannedMeal[],
  selector: Selector,
  byId: ReadonlyMap<string, LibraryItem>,
  target: number,
  ctx: { dayIndex: number; localDate: string; used: Set<string>; training: boolean },
): PlannedMeal[] {
  let out = meals;
  // Up to two extras per meal for 3-meal days (high targets need them), three passes otherwise.
  const passes = Math.max(3, out.length * 2);
  for (let pass = 0; pass < passes; pass++) {
    const kcal = out.reduce((s, m) => s + m.totals.kcal, 0);
    if (kcal >= target * 0.9) break;
    const order = [...out.keys()].sort(
      (a, b) => (out[b]?.targetKcal ?? 0) - (out[a]?.targetKcal ?? 0),
    );
    const index = order[pass % order.length] ?? 0;
    const meal = out[index];
    if (!meal || meal.items.length === 0 || meal.items.length >= MAX_ITEMS_PER_MEAL) continue;
    const extra = selector.pick(
      ['side', 'snack', 'drink'],
      { ...ctx, slot: meal.slot },
      (i) => kcalPerServing(i) > 0,
    );
    if (!extra) continue;
    ctx.used.add(extra.id);
    const quantity = nearestStep((target - kcal) / kcalPerServing(extra), [0.5, 1, 1.5, 2]);
    out = out.map((m, i) =>
      i === index ? rebuild(m, [...m.items, plannedItem(extra, quantity)]) : m,
    );
    out = balanceKcal(out, byId, target);
  }
  return out;
}

/**
 * Brings the day within ±5% of the calorie target where possible by moving staple (then main,
 * complete and snack) portions in half steps.
 */
function balanceKcal(
  meals: PlannedMeal[],
  byId: ReadonlyMap<string, LibraryItem>,
  target: number,
): PlannedMeal[] {
  let out = meals;
  const roleOrder: readonly PlanRole[] = ['staple', 'main', 'complete', 'snack', 'drink', 'side'];
  for (let guard = 0; guard < 24; guard++) {
    const kcal = out.reduce((s, m) => s + m.totals.kcal, 0);
    const over = kcal > target * 1.05;
    const under = kcal < target * 0.95;
    if (!over && !under) break;
    const gap = Math.abs(kcal - target);
    let changed = false;
    for (const role of roleOrder) {
      // The item whose half-step change gets closest to the target.
      let chosen: { meal: number; item: number; quantity: number; after: number } | undefined;
      for (const [mi, m] of out.entries()) {
        for (const [ii, it] of m.items.entries()) {
          const item = byId.get(it.itemId);
          if (!item || !planRoles(item).includes(role)) continue;
          const quantity = it.quantity + (over ? -0.5 : 0.5);
          // Staples (roti, rice) may go to four portions for high targets; dishes stay ≤ 3.
          if (quantity < 0.5 || quantity > (role === 'staple' ? MAX_STAPLE_PORTIONS : 3)) continue;
          const after = Math.abs(kcal + (over ? -1 : 1) * 0.5 * kcalPerServing(item) - target);
          if (after < gap && (!chosen || after < chosen.after))
            chosen = { meal: mi, item: ii, quantity, after };
        }
      }
      if (chosen) {
        out = out.map((m, mi) => {
          if (mi !== chosen.meal) return m;
          const items = m.items.map((it, ii) => {
            const item = byId.get(it.itemId);
            return ii === chosen.item && item
              ? plannedItem(item, chosen.quantity, it.servingKey)
              : it;
          });
          return rebuild(m, items);
        });
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return out;
}
