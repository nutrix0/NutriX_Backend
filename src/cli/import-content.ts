/**
 * Imports all published content (exercises, foods and recipes, badges) from content/*.json.
 * Compiled into the image, so production can run it as a one-off job after migrations:
 *
 *   node dist/cli/import-content.js            # validate everything, then import
 *   node dist/cli/import-content.js --check    # validate only, no database
 *   node dist/cli/import-content.js --reviewed-by "Name, credential"
 *
 * Every import is idempotent and never overwrites items owned by the CMS (see docs/cms.md).
 * The npm scripts (content:exercises, content:nutrition, content:achievements) do the same per
 * type during development.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../config/env.js';
import { connectMongo, disconnectMongo } from '../core/db/mongo.js';
import { createLogger } from '../core/logger.js';
import { checkNutritionContent } from '../modules/nutrition/content.js';
import { Food, Recipe } from '../modules/nutrition/food.model.js';
import { importNutrition } from '../modules/nutrition/nutrition-import.js';
import {
  checkAchievementFile,
  importAchievements,
} from '../modules/progress/achievement-import.js';
import { Achievement } from '../modules/progress/progress.models.js';
import { checkExerciseFile, importExercises } from '../modules/workouts/exercise-import.js';
import { Exercise } from '../modules/workouts/exercise.model.js';

/* eslint-disable no-console -- command-line tool */
const args = process.argv.slice(2);
const valueOf = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dir = path.resolve(valueOf('--dir') ?? 'content');
const read = (file: string): unknown => JSON.parse(readFileSync(path.join(dir, file), 'utf8'));

const exercises = read('exercises.json');
const foods = read('foods.json');
const recipes = read('recipes.json');
const achievements = read('achievements.json');

const problems = [
  ...checkExerciseFile(exercises).problems.map((p) => `exercises: ${p}`),
  ...checkNutritionContent(foods, recipes).problems.map((p) => `nutrition: ${p}`),
  ...checkAchievementFile(achievements).problems.map((p) => `achievements: ${p}`),
];
if (problems.length) {
  console.error(`✗ ${problems.length} problem(s):\n${problems.join('\n')}`);
  process.exit(1);
}
console.log('✓ exercises, foods, recipes and achievements are valid');
if (args.includes('--check')) process.exit(0);

const env = loadEnv();
const logger = createLogger(env, 'nutrix-import');
await connectMongo(env, logger, 'nutrix-import');
try {
  const reviewedBy = valueOf('--reviewed-by');
  const options = {
    retireMissing: args.includes('--retire-missing'),
    ...(reviewedBy ? { reviewedBy } : {}),
  };
  const ex = await importExercises(Exercise, exercises, options);
  console.log(`exercises: ${ex.created} created, ${ex.updated} updated, ${ex.unchanged} unchanged`);
  const nu = await importNutrition({ foods: Food, recipes: Recipe }, foods, recipes, options);
  for (const kind of ['foods', 'recipes'] as const) {
    const r = nu[kind];
    console.log(`${kind}: ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged`);
  }
  const ach = await importAchievements(Achievement, achievements);
  console.log(
    `achievements: ${ach.created} created, ${ach.updated} updated, ${ach.unchanged} unchanged`,
  );
} finally {
  await disconnectMongo();
}
