import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../../src/core/http/errors.js';
import { validateRequest } from '../../src/core/http/validate.js';

const fakeReq = (parts: Partial<Pick<Request, 'body' | 'query' | 'params'>>) =>
  parts as unknown as Request;

describe('validateRequest', () => {
  const schemas = {
    params: z.object({ id: z.string().length(24) }),
    query: z.object({ limit: z.coerce.number().int().max(50).default(20) }),
    body: z.object({ weightKg: z.number().min(20).max(400) }),
  };

  it('returns parsed, typed values', () => {
    const out = validateRequest(
      fakeReq({ params: { id: 'a'.repeat(24) }, query: {}, body: { weightKg: 72.5 } }),
      schemas,
    );
    expect(out).toEqual({
      params: { id: 'a'.repeat(24) },
      query: { limit: 20 },
      body: { weightKg: 72.5 },
    });
  });

  it('collects errors from every part into one VALIDATION_FAILED error', () => {
    let caught: unknown;
    try {
      validateRequest(
        fakeReq({ params: { id: 'short' }, query: { limit: '500' }, body: { weightKg: 5 } }),
        schemas,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    const err = caught as AppError;
    expect(err.status).toBe(400);
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.errors?.map((e) => e.path)).toEqual(['params.id', 'query.limit', 'body.weightKg']);
  });

  it('rejects a missing body', () => {
    expect(() => validateRequest(fakeReq({ body: undefined }), { body: schemas.body })).toThrow(
      AppError,
    );
  });
});
