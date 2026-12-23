/**
 * Writes content published or retired in the CMS back to content/*.json (database from .env).
 *   npm run content:export              # update the files
 *   npm run content:export -- --check   # show what would change, write nothing
 * Then review the diff, commit it, and run the imports: matching items return to source 'import'.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as prettier from 'prettier';
import type { Model } from 'mongoose';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/core/db/mongo.js';
import { createLogger } from '../src/core/logger.js';
import { buildAdapters } from '../src/modules/cms/adapters.js';
import { CONTENT_FILES, cmsUpdates, mergeEntries } from '../src/modules/cms/content-export.js';
import { CONTENT_TYPES, ContentRevision } from '../src/modules/cms/revision.model.js';
import { Food, Recipe } from '../src/modules/nutrition/food.model.js';
import { Achievement } from '../src/modules/progress/progress.models.js';
import { Exercise } from '../src/modules/workouts/exercise.model.js';

const check = process.argv.includes('--check');
const env = loadEnv();
const logger = createLogger(env, 'nutrix-export');
await connectMongo(env, logger, 'nutrix-export');

/* eslint-disable no-console */
try {
  const models = { exercises: Exercise, foods: Food, recipes: Recipe, achievements: Achievement };
  const adapters = buildAdapters(models);
  let changed = 0;
  for (const type of CONTENT_TYPES) {
    const { file, keyField, wrapper } = CONTENT_FILES[type];
    const updates = await cmsUpdates(
      models[type] as unknown as Model<object>,
      type,
      adapters[type],
      ContentRevision,
    );
    if (!updates.size) continue;
    const full = path.resolve(file);
    const raw = JSON.parse(readFileSync(full, 'utf8')) as unknown;
    const entries = (wrapper ? (raw as Record<string, unknown>)[wrapper] : raw) as Record<
      string,
      unknown
    >[];
    const result = mergeEntries(entries, keyField, updates);
    const touched = result.replaced.length + result.added.length + result.removed.length;
    console.log(
      `${file}: ${result.replaced.length} replaced, ${result.added.length} added, ${result.removed.length} removed`,
    );
    for (const [label, keys] of [
      ['replaced', result.replaced],
      ['added', result.added],
      ['removed', result.removed],
    ] as const)
      if (keys.length) console.log(`  ${label}: ${keys.join(', ')}`);
    if (type === 'foods' && touched)
      console.log(
        '  note: foods.json is built from content/food-sources.json; mirror these changes there too; until then content:foods:build stops and lists them instead of overwriting.',
      );
    if (!touched || check) continue;
    changed += touched;
    const next = wrapper ? { ...(raw as object), [wrapper]: result.entries } : result.entries;
    const options = (await prettier.resolveConfig(full)) ?? {};
    writeFileSync(
      full,
      await prettier.format(JSON.stringify(next), { ...options, filepath: full }),
    );
  }
  console.log(
    check
      ? 'Check only: nothing written.'
      : changed
        ? 'Files updated. Review and commit them, then run the imports.'
        : 'Nothing to export: the files already match the CMS.',
  );
} finally {
  await disconnectMongo();
}
