/**
 * Builds content/foods.json from content/food-sources.json and the USDA FoodData Central
 * SR Legacy CSV download (public domain, CC0 1.0: https://fdc.nal.usda.gov/download-datasets).
 *
 *   npm run content:foods:build -- --usda <dir containing food.csv and food_nutrient.csv>
 *
 * Fails loudly if a source's fdcId doesn't exist or its description doesn't contain `expect`.
 * Output is deterministic (source order, fixed rounding) and Prettier-formatted.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { format } from 'prettier';
import type { Nutrients } from '../src/engine/nutrition/nutrients.js';
import type { QualityGrade } from '../src/engine/nutrition/vocab.js';
import {
  FoodContentSchema,
  FoodSourceSchema,
  GRADE_UNCERTAINTY_PCT,
  type FoodContent,
  type FoodSource,
} from '../src/modules/nutrition/content.js';

/* eslint-disable no-console */
const args = process.argv.slice(2);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const usdaDir = value('--usda');
if (!usdaDir) {
  console.error('Usage: npm run content:foods:build -- --usda <SR Legacy CSV directory>');
  process.exit(2);
}
const sourcesFile = path.resolve(value('--sources') ?? 'content/food-sources.json');
const outFile = path.resolve(value('--out') ?? 'content/foods.json');

/** USDA nutrient ids (nutrient.csv) → our keys. */
const NUTRIENT_IDS: Record<string, keyof Nutrients> = {
  '1008': 'kcal',
  '1003': 'proteinG',
  '1005': 'carbsG',
  '1004': 'fatG',
  '1079': 'fibreG',
  '2000': 'sugarG',
  '1093': 'sodiumMg',
};
/** Nutrients that may be missing in SR Legacy (→ 0 and grade B). */
const OPTIONAL: readonly (keyof Nutrients)[] = ['fibreG', 'sugarG', 'sodiumMg'];

/** Minimal RFC 4180 parser for the FDC files (every field quoted, "" escapes). */
function* csvRows(text: string): Generator<string[]> {
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      yield row;
      row = [];
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    yield row;
  }
}

function readCsv(file: string): { header: string[]; rows: Generator<string[]> } {
  const rows = csvRows(readFileSync(path.join(usdaDir as string, file), 'utf8'));
  const first = rows.next();
  const header: string[] = first.done ? [] : first.value;
  return { header, rows };
}

const sources: FoodSource[] = (JSON.parse(readFileSync(sourcesFile, 'utf8')) as unknown[]).map(
  (raw, i) => {
    const parsed = FoodSourceSchema.safeParse(raw);
    if (!parsed.success) {
      console.error(`food-sources[${i}] is invalid:`, parsed.error.issues);
      process.exit(1);
    }
    return parsed.data;
  },
);
const wanted = new Set(sources.flatMap((s) => (s.usda ? [String(s.usda.fdcId)] : [])));

const descriptions = new Map<string, string>();
{
  const { header, rows } = readCsv('food.csv');
  const id = header.indexOf('fdc_id');
  const desc = header.indexOf('description');
  for (const r of rows) {
    const fdc = r[id];
    if (fdc && wanted.has(fdc)) descriptions.set(fdc, r[desc] ?? '');
  }
}
const amounts = new Map<string, Partial<Nutrients>>();
{
  const { header, rows } = readCsv('food_nutrient.csv');
  const fdcCol = header.indexOf('fdc_id');
  const nutCol = header.indexOf('nutrient_id');
  const amtCol = header.indexOf('amount');
  for (const r of rows) {
    const fdc = r[fdcCol];
    const key = NUTRIENT_IDS[r[nutCol] ?? ''];
    if (!fdc || !key || !wanted.has(fdc)) continue;
    const entry = amounts.get(fdc) ?? {};
    entry[key] = Number(r[amtCol]);
    amounts.set(fdc, entry);
  }
}

const round = (key: keyof Nutrients, v: number) =>
  key === 'kcal' || key === 'sodiumMg' ? Math.round(v) : Math.round(v * 100) / 100;

const errors: string[] = [];
const built: FoodContent[] = [];
for (const s of sources) {
  const { usda, estimated, ...identity } = s;
  let per100g: Nutrients;
  let quality: FoodContent['quality'];
  if (usda) {
    const fdc = String(usda.fdcId);
    const description = descriptions.get(fdc);
    if (description === undefined) {
      errors.push(`${s.slug}: USDA fdcId ${fdc} not found`);
      continue;
    }
    if (!description.toLowerCase().includes(usda.expect.toLowerCase())) {
      errors.push(
        `${s.slug}: USDA ${fdc} is "${description}", which doesn't contain "${usda.expect}"`,
      );
      continue;
    }
    const a = amounts.get(fdc) ?? {};
    if (
      a.kcal === undefined ||
      a.proteinG === undefined ||
      a.fatG === undefined ||
      a.carbsG === undefined
    ) {
      errors.push(`${s.slug}: USDA ${fdc} lacks energy or a macronutrient`);
      continue;
    }
    const missing = OPTIONAL.filter((k) => a[k] === undefined);
    per100g = Object.fromEntries(
      Object.values(NUTRIENT_IDS).map((k: keyof Nutrients) => [k, round(k, a[k] ?? 0)]),
    ) as Nutrients;
    const grade: QualityGrade = missing.length || usda.proxy ? 'B' : 'A';
    const notes = [
      usda.proxy ? `Stand-in: ${usda.proxy}` : null,
      missing.length ? `Not in source (set to 0): ${missing.join(', ')}` : null,
    ].filter((x): x is string => x !== null);
    quality = {
      source: 'USDA_SR',
      grade,
      reference: `USDA FDC ${fdc}: ${description}`,
      ...(notes.length ? { note: notes.join('. ') } : {}),
    };
  } else if (estimated) {
    per100g = estimated.per100g;
    quality = {
      source: 'estimated',
      grade: 'C',
      reference: estimated.reference,
      note: estimated.basis.slice(0, 300),
    };
  } else continue;

  const food: FoodContent = {
    ...identity,
    per100g,
    quality,
    uncertaintyPct: GRADE_UNCERTAINTY_PCT[quality.grade],
  };
  const check = FoodContentSchema.safeParse(food);
  if (!check.success)
    errors.push(`${s.slug}: ${check.error.issues.map((i) => i.message).join('; ')}`);
  else built.push(check.data);
}

if (errors.length) {
  console.error(`✗ ${errors.length} problem(s):\n${errors.join('\n')}`);
  process.exit(1);
}
// foods.json can hold changes made in the CMS (written back by `npm run content:export`) that
// food-sources.json doesn't produce. Never drop them silently.
if (existsSync(outFile) && !args.includes('--overwrite')) {
  const previous = new Map(
    (JSON.parse(readFileSync(outFile, 'utf8')) as FoodContent[]).map((f) => [f.slug, f]),
  );
  const nextSlugs = new Set(built.map((f) => f.slug));
  const differs = [
    ...built.filter((f) => previous.has(f.slug) && !isDeepStrictEqual(previous.get(f.slug), f)),
    ...[...previous.values()].filter((f) => !nextSlugs.has(f.slug)),
  ].map((f) => f.slug);
  if (differs.length) {
    console.error(
      `✗ ${differs.length} food(s) in ${path.basename(outFile)} differ from what the sources build:\n  ` +
        differs.join(', ') +
        '\nThese are usually CMS edits exported with content:export. Mirror them into ' +
        'food-sources.json, or re-run with --overwrite to discard them.',
    );
    process.exit(1);
  }
}
writeFileSync(outFile, await format(JSON.stringify(built), { parser: 'json', printWidth: 100 }));
const grades = built.reduce<Record<string, number>>(
  (acc, f) => ((acc[f.quality.grade] = (acc[f.quality.grade] ?? 0) + 1), acc),
  {},
);
console.log(
  `✓ Wrote ${built.length} foods to ${path.relative(process.cwd(), outFile)} (grades ${JSON.stringify(grades)})`,
);
