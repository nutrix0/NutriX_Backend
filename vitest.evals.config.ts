import { defineConfig } from 'vitest/config';

/**
 * Live model evals (paid). Never part of `npm test` or CI: they run only when
 * RUN_LIVE_EVALS=1 and ANTHROPIC_API_KEY are both set, and stop at EVAL_MAX_USD.
 */
export default defineConfig({
  test: {
    include: ['evals/**/*.eval.ts'],
    environment: 'node',
    testTimeout: 15 * 60_000,
    fileParallelism: false,
  },
});
