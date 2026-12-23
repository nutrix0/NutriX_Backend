/**
 * Imports the badge definitions into the database configured in .env.
 *   npm run content:achievements            # validate + import content/achievements.json
 *   npm run content:achievements -- --check # validate only, no database
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/core/db/mongo.js';
import { createLogger } from '../src/core/logger.js';
import {
  checkAchievementFile,
  importAchievements,
} from '../src/modules/progress/achievement-import.js';
import { Achievement } from '../src/modules/progress/progress.models.js';

const args = process.argv.slice(2);
const file = path.resolve('content/achievements.json');
const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));

/* eslint-disable no-console */
const { problems, items } = checkAchievementFile(raw);
if (problems.length) {
  console.error(`✗ ${file} has ${problems.length} problem(s):\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`✓ ${items.length} achievements in ${file} are valid`);
if (args.includes('--check')) process.exit(0);

const env = loadEnv();
const logger = createLogger(env, 'nutrix-import');
await connectMongo(env, logger, 'nutrix-import');
try {
  const r = await importAchievements(Achievement, raw);
  console.log(
    `Imported: ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged, ${r.deactivated} deactivated`,
  );
} finally {
  await disconnectMongo();
}
