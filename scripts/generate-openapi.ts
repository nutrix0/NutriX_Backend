// Writes the OpenAPI document to docs/openapi.json (committed, so clients can generate types).
import { writeFile } from 'node:fs/promises';
import { generateOpenApiDocument } from '../src/core/openapi/registry.js';
import { buildApiRegistry } from '../src/routes.js';

const pkg = (await import('../package.json', { with: { type: 'json' } })).default as {
  version: string;
};
const document = generateOpenApiDocument(buildApiRegistry(), {
  title: 'NutriX API',
  version: pkg.version,
});
const target = new URL('../docs/openapi.json', import.meta.url);
await writeFile(target, `${JSON.stringify(document, null, 2)}\n`);
process.stdout.write(`Wrote ${target.pathname}\n`);
