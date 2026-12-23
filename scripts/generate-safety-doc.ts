import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { renderSafetyRulesDoc } from '../src/modules/health/safety-doc.js';

const out = path.resolve('docs/safety-rules.md');
writeFileSync(out, renderSafetyRulesDoc());
// eslint-disable-next-line no-console
console.log(`Wrote ${out}`);
