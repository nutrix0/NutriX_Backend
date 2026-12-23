/**
 * NutriX fitness engine: pure, deterministic calculations and safety rules. Nothing in this
 * folder may import I/O (database, HTTP, queues) or randomness; ESLint enforces the imports.
 */
export * from './age.js';
export * from './body.js';
export * from './energy.js';
export * from './safety.js';
export * from './targets.js';
export * from './trend.js';
export * from './vocab.js';
export * from './workout/index.js';
export * from './nutrition/index.js';
export * from './ai/index.js';
export * from './progress/index.js';
