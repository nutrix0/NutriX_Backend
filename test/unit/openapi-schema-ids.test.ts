import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** Every `.meta({ id: 'Name' })` in src, with where it is declared. */
function schemaIds(dir: string, out: Map<string, string[]> = new Map()) {
  for (const entry of readdirSync(dir)) {
    const file = path.join(dir, entry);
    if (statSync(file).isDirectory()) {
      schemaIds(file, out);
      continue;
    }
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\.meta\(\{\s*id:\s*'([A-Za-z0-9]+)'/g)) {
      const id = match[1] as string;
      out.set(id, [...(out.get(id) ?? []), path.relative(process.cwd(), file)]);
    }
  }
  return out;
}

describe('OpenAPI component ids', () => {
  // Two schemas with the same id collapse into one component, so one route's docs (and the
  // clients generated from them) silently describe the other route's shape.
  it('are unique across the codebase', () => {
    const ids = schemaIds(path.resolve('src'));
    expect(ids.size).toBeGreaterThan(50);
    const duplicates = [...ids].filter(([, files]) => files.length > 1);
    expect(duplicates).toEqual([]);
  });
});
