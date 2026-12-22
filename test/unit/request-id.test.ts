import { describe, expect, it } from 'vitest';
import { resolveRequestId } from '../../src/core/middleware/http-logger.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

describe('resolveRequestId', () => {
  it('keeps a well-formed caller id', () => {
    expect(resolveRequestId('mobile-01J9ZX3K8Q')).toBe('mobile-01J9ZX3K8Q');
  });

  it.each([
    undefined,
    '',
    'short',
    'has spaces in it',
    '<script>alert(1)</script>',
    'x'.repeat(129),
  ])('replaces unsafe or missing id %j with a ULID', (value) => {
    expect(resolveRequestId(value)).toMatch(ULID);
  });

  it('uses the first value when the header is repeated', () => {
    expect(resolveRequestId(['first-id-123', 'second-id-456'])).toBe('first-id-123');
  });
});
