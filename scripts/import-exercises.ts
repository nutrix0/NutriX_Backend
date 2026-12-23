/**
 * Imports the exercise library into the database configured in .env.
 *   npm run content:exercises                 # validate + import content/exercises.json
 *   npm run content:exercises -- --check      # validate only, no database
 *   npm run content:exercises -- --retire-missing --reviewed-by "Name, credential"
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/core/db/mongo.js';
import { createLogger } from '../src/core/logger.js';
import { Exercise } from '../src/modules/workouts/exercise.model.js';
import { checkExerciseFile, importExercises } from '../src/modules/workouts/exercise-import.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = path.resolve(value('--file') ?? 'content/exercises.json');
const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));

/* eslint-disable no-console */
const { problems, exercises } = checkExerciseFile(raw);
if (problems.length) {
  console.error(`✗ ${file} has ${problems.length} problem(s):\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`✓ ${exercises.length} exercises in ${file} are valid`);
if (flag('--check')) process.exit(0);

const env = loadEnv();
const logger = createLogger(env, 'nutrix-import');
await connectMongo(env, logger, 'nutrix-import');
try {
  const reviewedBy = value('--reviewed-by');
  const report = await importExercises(Exercise, raw, {
    retireMissing: flag('--retire-missing'),
    ...(reviewedBy ? { reviewedBy } : {}),
  });
  console.log(
    `Imported: ${report.created} created, ${report.updated} updated, ${report.unchanged} unchanged, ${report.retired} retired`,
  );
} finally {
  await disconnectMongo();
}
