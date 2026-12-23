/**
 * Imports the food and recipe library into the database configured in .env.
 *   npm run content:nutrition                 # validate + import content/foods.json and recipes.json
 *   npm run content:nutrition -- --check      # validate only, no database
 *   npm run content:nutrition -- --retire-missing --reviewed-by "Name, credential"
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/core/db/mongo.js';
import { createLogger } from '../src/core/logger.js';
import { checkNutritionContent } from '../src/modules/nutrition/content.js';
import { Food, Recipe } from '../src/modules/nutrition/food.model.js';
import { importNutrition } from '../src/modules/nutrition/nutrition-import.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const foodsFile = path.resolve(value('--foods') ?? 'content/foods.json');
const recipesFile = path.resolve(value('--recipes') ?? 'content/recipes.json');
const rawFoods: unknown = JSON.parse(readFileSync(foodsFile, 'utf8'));
const rawRecipes: unknown = JSON.parse(readFileSync(recipesFile, 'utf8'));

/* eslint-disable no-console */
const check = checkNutritionContent(rawFoods, rawRecipes);
if (check.problems.length) {
  console.error(`✗ ${check.problems.length} problem(s):\n${check.problems.join('\n')}`);
  process.exit(1);
}
console.log(`✓ ${check.foods.length} foods and ${check.recipes.length} recipes are valid`);
if (flag('--check')) process.exit(0);

const env = loadEnv();
const logger = createLogger(env, 'nutrix-import');
await connectMongo(env, logger, 'nutrix-import');
try {
  const reviewedBy = value('--reviewed-by');
  const report = await importNutrition({ foods: Food, recipes: Recipe }, rawFoods, rawRecipes, {
    retireMissing: flag('--retire-missing'),
    ...(reviewedBy ? { reviewedBy } : {}),
  });
  for (const kind of ['foods', 'recipes'] as const) {
    const r = report[kind];
    console.log(
      `${kind}: ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged, ${r.retired} retired`,
    );
  }
} finally {
  await disconnectMongo();
}
