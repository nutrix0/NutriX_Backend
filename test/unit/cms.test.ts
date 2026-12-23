import { createHmac } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { contentHash, importDecision, stableStringify } from '../../src/modules/cms/cms-meta.js';
import { mergeEntries } from '../../src/modules/cms/content-export.js';
import { diffContent } from '../../src/modules/cms/diff.js';
import { HttpWebRevalidator } from '../../src/modules/cms/revalidate.js';

describe('content hash', () => {
  it('ignores key order and undefined members', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}',
    );
    expect(contentHash({ a: 1, b: 2 })).toBe(contentHash({ b: 2, a: 1 }));
    expect(contentHash({ a: 1 })).not.toBe(contentHash({ a: 2 }));
  });

  it('decides what an import may write', () => {
    const h = contentHash({ slug: 'x' });
    expect(importDecision(undefined, h)).toBe('write');
    expect(importDecision({ source: 'import', contentHash: 'other' }, h)).toBe('write');
    expect(importDecision({ source: 'cms', contentHash: h }, h)).toBe('write');
    expect(importDecision({ source: 'cms', contentHash: 'other' }, h)).toBe('conflict');
    expect(importDecision({ source: 'cms', contentHash: h, retired: true }, h)).toBe('conflict');
  });
});

describe('diffContent', () => {
  it('reports nested, array and primitive-array changes', () => {
    const from = {
      slug: 'a',
      name: { en: 'A', hi: 'ए' },
      allergens: ['milk'],
      servings: [{ key: 'one', grams: 10 }],
    };
    const to = {
      slug: 'a',
      name: { en: 'A!' },
      allergens: ['milk', 'soy'],
      servings: [
        { key: 'one', grams: 12 },
        { key: 'two', grams: 20 },
      ],
    };
    expect(diffContent(from, to)).toEqual([
      { path: 'allergens', op: 'changed', from: ['milk'], to: ['milk', 'soy'] },
      { path: 'name.en', op: 'changed', from: 'A', to: 'A!' },
      { path: 'name.hi', op: 'removed', from: 'ए' },
      { path: 'servings[0].grams', op: 'changed', from: 10, to: 12 },
      { path: 'servings[1]', op: 'added', to: { key: 'two', grams: 20 } },
    ]);
    expect(diffContent(undefined, { a: 1 })).toEqual([
      { path: '(item)', op: 'added', to: { a: 1 } },
    ]);
    expect(diffContent(from, structuredClone(from))).toEqual([]);
  });
});

describe('mergeEntries', () => {
  it('replaces, appends and removes by key, keeping file order', () => {
    const entries = [
      { slug: 'a', v: 1 },
      { slug: 'b', v: 1 },
      { slug: 'c', v: 1 },
    ];
    const result = mergeEntries(
      entries,
      'slug',
      new Map([
        ['b', { slug: 'b', v: 2 }],
        ['c', null],
        ['d', { slug: 'd', v: 1 }],
        ['a', { slug: 'a', v: 1 }],
      ]),
    );
    expect(result.entries.map((e) => e.slug)).toEqual(['a', 'b', 'd']);
    expect(result).toMatchObject({ replaced: ['b'], added: ['d'], removed: ['c'] });
  });
});

describe('HttpWebRevalidator', () => {
  const logger = pino({ level: 'silent' });
  const request = { type: 'foods' as const, keys: ['a'], paths: ['/foods/a'], version: 3 };

  it('signs the body with a timestamped HMAC', async () => {
    const calls: { headers: Record<string, string>; body: string }[] = [];
    const revalidator = new HttpWebRevalidator({
      url: 'https://web.test/api/revalidate',
      secret: 's'.repeat(32),
      logger,
      now: () => 1_700_000_000_000,
      fetch: ((_url: string, init: RequestInit) => {
        calls.push({ headers: init.headers as Record<string, string>, body: init.body as string });
        return Promise.resolve(new Response(null, { status: 200 }));
      }) as typeof fetch,
    });
    expect(await revalidator.deliver(request)).toBe(true);
    const [call] = calls;
    expect(JSON.parse(call!.body)).toEqual(request);
    expect(call!.headers['X-NutriX-Timestamp']).toBe('1700000000');
    const expected = createHmac('sha256', 's'.repeat(32))
      .update(`1700000000.${call!.body}`)
      .digest('hex');
    expect(call!.headers['X-NutriX-Signature']).toBe(`sha256=${expected}`);
  });

  it('retries failures and gives up quietly', async () => {
    let attempts = 0;
    const revalidator = new HttpWebRevalidator({
      url: 'https://web.test/api/revalidate',
      secret: 's'.repeat(32),
      logger,
      delaysMs: [0, 1, 1],
      fetch: () => {
        attempts += 1;
        return attempts < 3
          ? Promise.reject(new Error('down'))
          : Promise.resolve(new Response(null, { status: 503 }));
      },
    });
    expect(await revalidator.deliver(request)).toBe(false);
    expect(attempts).toBe(3);
  });
});
