import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError, ErrorCode, errors } from '../../src/core/http/errors.js';
import { fieldErrorsFromZod, ProblemSchema, toProblem } from '../../src/core/http/problem.js';

describe('toProblem', () => {
  it('maps an AppError with field errors and context', () => {
    const err = errors.validation([{ path: 'body.weightKg', message: 'Too small' }]);
    const { problem, unexpected } = toProblem(err, {
      instance: '/v1/x',
      requestId: 'req-12345678',
    });
    expect(problem).toEqual({
      type: 'urn:nutrix:problem:validation-failed',
      title: 'Request validation failed',
      status: 400,
      code: 'VALIDATION_FAILED',
      detail: 'One or more fields are invalid.',
      errors: [{ path: 'body.weightKg', message: 'Too small' }],
      instance: '/v1/x',
      requestId: 'req-12345678',
    });
    expect(unexpected).toBe(false);
    expect(ProblemSchema.safeParse(problem).success).toBe(true);
  });

  it('passes through extra headers', () => {
    const err = new AppError(429, ErrorCode.RATE_LIMITED, { headers: { 'Retry-After': '30' } });
    expect(toProblem(err).headers).toEqual({ 'Retry-After': '30' });
  });

  it.each([
    ['entity.too.large', 413, 'PAYLOAD_TOO_LARGE'],
    ['entity.parse.failed', 400, 'MALFORMED_JSON'],
    ['charset.unsupported', 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ['request.aborted', 400, 'VALIDATION_FAILED'],
  ])('maps body-parser error %s', (type, status, code) => {
    const { problem } = toProblem(Object.assign(new Error('raw parser message'), { type, status }));
    expect(problem.status).toBe(status);
    expect(problem.code).toBe(code);
    expect(problem.detail).not.toContain('raw parser message');
  });

  it('hides the details of unexpected errors', () => {
    const { problem, unexpected } = toProblem(new Error('connection to 10.0.0.5 refused'));
    expect(problem.status).toBe(500);
    expect(problem.code).toBe('INTERNAL');
    expect(JSON.stringify(problem)).not.toContain('10.0.0.5');
    expect(unexpected).toBe(true);
  });

  it('treats thrown non-errors as internal errors', () => {
    expect(toProblem('boom').problem.code).toBe('INTERNAL');
    expect(toProblem(null).problem.code).toBe('INTERNAL');
  });
});

describe('fieldErrorsFromZod', () => {
  it('prefixes paths with the request location', () => {
    const result = z.object({ a: z.object({ b: z.number() }) }).safeParse({ a: { b: 'x' } });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(fieldErrorsFromZod(result.error, 'body')).toEqual([
      expect.objectContaining({ path: 'body.a.b', code: 'invalid_type' }),
    ]);
  });
});
