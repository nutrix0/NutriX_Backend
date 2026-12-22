import type { Request } from 'express';
import type { z } from 'zod';
import { errors, type FieldError } from './errors.js';
import { fieldErrorsFromZod } from './problem.js';

type Schemas = {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
};

type Output<S extends Schemas> = {
  [K in keyof S]: S[K] extends z.ZodType ? z.output<S[K]> : never;
};

/**
 * Validates request parts against Zod schemas and returns the typed, parsed values.
 * Collects issues from every part before throwing a single VALIDATION_FAILED error.
 *
 * Usage inside a handler: `const { body, query } = validateRequest(req, { body: X, query: Y });`
 * (Express 5 makes `req.query` read-only, so parsed values are returned, not written back.)
 */
export function validateRequest<S extends Schemas>(req: Request, schemas: S): Output<S> {
  const result: Record<string, unknown> = {};
  const fieldErrors: FieldError[] = [];

  for (const location of ['params', 'query', 'body'] as const) {
    const schema = schemas[location];
    if (!schema) continue;
    const parsed = schema.safeParse(req[location] as unknown);
    if (parsed.success) {
      result[location] = parsed.data;
    } else {
      fieldErrors.push(...fieldErrorsFromZod(parsed.error, location));
    }
  }

  if (fieldErrors.length > 0) throw errors.validation(fieldErrors);
  return result as Output<S>;
}
