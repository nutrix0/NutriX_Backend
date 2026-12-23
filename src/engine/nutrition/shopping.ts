/**
 * Weekly shopping list: recipes expanded into raw ingredients, foods counted as they are.
 */
import { servingOf } from './planner.js';
import type { FoodInfo, LibraryItem, Text } from './types.js';
import { FOOD_CATEGORIES, type FoodCategory } from './vocab.js';

export interface ShoppingItem {
  foodId: string;
  slug: string;
  name: Text;
  /** Rounded up: to 10 g for spices and condiments, 50 g otherwise. */
  grams: number;
}

export interface ShoppingList {
  groups: { category: FoodCategory; items: ShoppingItem[] }[];
  /** Plan items the library doesn't know (skipped). */
  unknownItemIds: string[];
}

export interface ShoppablePlan {
  days: readonly {
    meals: readonly {
      items: readonly { itemId: string; servingKey: string; quantity: number }[];
    }[];
  }[];
}

const roundUp = (grams: number, step: number) => Math.max(step, Math.ceil(grams / step) * step);

export function buildShoppingList(
  plan: ShoppablePlan,
  library: ReadonlyMap<string, LibraryItem>,
): ShoppingList {
  const grams = new Map<string, number>();
  const unknown = new Set<string>();
  const add = (foodId: string, g: number) => grams.set(foodId, (grams.get(foodId) ?? 0) + g);

  for (const day of plan.days) {
    for (const meal of day.meals) {
      for (const it of meal.items) {
        const item = library.get(it.itemId);
        const serving = item ? servingOf(item, it.servingKey) : undefined;
        if (!item || !serving) {
          unknown.add(it.itemId);
          continue;
        }
        const eatenGrams = serving.grams * it.quantity;
        if (item.kind === 'food') {
          add(item.id, eatenGrams);
          continue;
        }
        const factor = eatenGrams / item.cookedYieldGrams;
        for (const ing of item.ingredients) {
          if (!library.has(ing.foodId)) unknown.add(ing.foodId);
          else add(ing.foodId, ing.grams * factor);
        }
      }
    }
  }

  const byCategory = new Map<FoodCategory, ShoppingItem[]>();
  for (const [foodId, g] of grams) {
    const food = library.get(foodId);
    if (food?.kind !== 'food') continue;
    const f: FoodInfo = food;
    const step = f.category === 'spice_condiment' ? 10 : 50;
    const list = byCategory.get(f.category) ?? [];
    list.push({ foodId, slug: f.slug, name: f.name, grams: roundUp(g, step) });
    byCategory.set(f.category, list);
  }

  return {
    groups: FOOD_CATEGORIES.filter((c) => byCategory.has(c)).map((category) => ({
      category,
      items: (byCategory.get(category) ?? []).sort((a, b) =>
        a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0,
      ),
    })),
    unknownItemIds: [...unknown].sort(),
  };
}
