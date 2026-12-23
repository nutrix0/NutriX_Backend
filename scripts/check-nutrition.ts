/**
 * Validates content/foods.json and content/recipes.json together and prints a coverage summary.
 *   npm run content:nutrition:check
 * Exits non-zero on any problem. No database.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CUISINES, MEAL_SLOTS } from '../src/engine/nutrition/vocab.js';
import { checkNutritionContent } from '../src/modules/nutrition/content.js';

/* eslint-disable no-console */
const args = process.argv.slice(2);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const foodsFile = path.resolve(value('--foods') ?? 'content/foods.json');
const recipesFile = path.resolve(value('--recipes') ?? 'content/recipes.json');

const { problems, foods, recipes } = checkNutritionContent(
  JSON.parse(readFileSync(foodsFile, 'utf8')),
  JSON.parse(readFileSync(recipesFile, 'utf8')),
);

const count = <T>(items: readonly T[], key: (t: T) => string | readonly string[]) => {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    for (const v of typeof k === 'string' ? [k] : k) out[v] = (out[v] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
};

// Coverage requirements (content plan): every cuisine ≥ 2 recipes, every slot covered.
const byCuisine = count(recipes, (r) => r.recipe.cuisines);
const bySlot = count(recipes, (r) => r.recipe.mealSlots);
for (const c of CUISINES)
  if ((byCuisine[c] ?? 0) < 2)
    problems.push(`coverage: cuisine ${c} has ${byCuisine[c] ?? 0} recipes (need ≥ 2)`);
for (const s of MEAL_SLOTS)
  if (!bySlot[s]) problems.push(`coverage: meal slot ${s} has no recipes`);

console.log(`Foods: ${foods.length}`);
console.log(
  '  by category',
  count(foods, (f) => f.category),
);
console.log(
  '  by diet    ',
  count(foods, (f) => f.dietType),
);
console.log(
  '  by grade   ',
  count(foods, (f) => f.quality.grade),
);
console.log(
  `  estimated  : ${
    foods
      .filter((f) => f.quality.source === 'estimated')
      .map((f) => f.slug)
      .join(', ') || 'none'
  }`,
);
console.log(`  stand-ins  : ${foods.filter((f) => f.quality.note?.startsWith('Stand-in')).length}`);
console.log(`Recipes: ${recipes.length}`);
console.log(
  '  by diet    ',
  count(recipes, (r) => r.computed.dietType),
);
console.log('  by cuisine ', byCuisine);
console.log('  by slot    ', bySlot);
console.log(
  '  by role    ',
  count(recipes, (r) => r.recipe.role),
);
console.log(`  jain-friendly: ${recipes.filter((r) => r.computed.jainFriendly).length}`);
console.log(
  `  no onion/garlic: ${recipes.filter((r) => !r.computed.flags.includes('onion_garlic')).length}`,
);
console.log(
  `  cost tier 1: ${recipes.filter((r) => (r.recipe.costTier ?? r.computed.costTier) === 1).length}`,
);
console.log(
  '  high protein (≥ 12 g/serving) by diet',
  count(
    recipes.filter((r) => r.perServing.proteinG >= 12),
    (r) => r.computed.dietType,
  ),
);

if (problems.length) {
  console.error(`\n✗ ${problems.length} problem(s):\n${problems.join('\n')}`);
  process.exit(1);
}
console.log('\n✓ Nutrition content is valid');
