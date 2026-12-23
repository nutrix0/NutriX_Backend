import { describe, expect, it } from 'vitest';
import { AiBudget } from '../../src/ai/budget.js';
import { costMicroUsd, priceOf, UNKNOWN_MODEL_PRICE } from '../../src/ai/prices.js';
import { AiQuotaService, AI_QUOTAS } from '../../src/ai/quota.js';
import { windowOf } from '../../src/ai/windows.js';
import { AppError } from '../../src/core/http/errors.js';
import { MemoryAiCounterStore } from '../support/ai.js';

const usage = (inputTokens: number, outputTokens: number, cacheRead = 0, cacheWrite = 0) => ({
  inputTokens,
  outputTokens,
  cacheReadInputTokens: cacheRead,
  cacheCreationInputTokens: cacheWrite,
});

describe('prices', () => {
  it('charges list prices in micro-USD, rounded up', () => {
    // Haiku 5.5: $0.10 / $0.50 per MTok.
    expect(costMicroUsd('claude-haiku-5-5', usage(100_000, 0))).toBe(10_000);
    expect(costMicroUsd('claude-haiku-5-5', usage(0, 1_000_000))).toBe(500_000);
    expect(costMicroUsd('claude-haiku-5-5', usage(10_000, 2_000))).toBe(1_000 + 1_000);
    expect(costMicroUsd('claude-haiku-5-5', usage(1, 0))).toBe(1);
    // Sonnet 5.5: $2 / $10, cache reads $0.10, 5-minute cache writes $2.50.
    expect(costMicroUsd('claude-sonnet-5-5', usage(1_000, 1_000, 10_000, 4_000))).toBe(
      2_000 + 10_000 + 1_000 + 10_000,
    );
  });

  it('uses the long-context rate card for Haiku prompts over 100K tokens', () => {
    expect(costMicroUsd('claude-haiku-5-5', usage(100_001, 0))).toBe(Math.ceil(100_001 * 0.5));
  });

  it('charges unknown models at the most expensive known rate', () => {
    expect(priceOf('claude-unknown')).toBe(UNKNOWN_MODEL_PRICE);
    expect(costMicroUsd('claude-unknown', usage(1_000_000, 0))).toBe(4_000_000);
  });
});

describe('quota windows (UTC)', () => {
  it('days, Monday weeks and months', () => {
    const wed = new Date('2026-12-23T18:30:00Z');
    expect(windowOf('day', wed)).toEqual({
      key: '2026-12-23',
      resetAt: new Date('2026-12-24T00:00:00Z'),
    });
    expect(windowOf('week', wed)).toEqual({
      key: 'w2026-12-21',
      resetAt: new Date('2026-12-28T00:00:00Z'),
    });
    expect(windowOf('week', new Date('2026-12-27T23:59:59Z')).key).toBe('w2026-12-21');
    expect(windowOf('week', new Date('2026-12-28T00:00:00Z')).key).toBe('w2026-12-28');
    expect(windowOf('month', wed)).toEqual({
      key: 'm2026-12',
      resetAt: new Date('2027-01-01T00:00:00Z'),
    });
  });
});

describe('quotas', () => {
  const make = (now: Date, tier: 'free' | 'premium' = 'free') => {
    const store = new MemoryAiCounterStore();
    const quota = new AiQuotaService({
      store,
      prefix: 't',
      now: () => now,
      tierOf: () => Promise.resolve(tier),
    });
    return { store, quota };
  };

  it('free users get 10 chats a day, then 429 with the reset time', async () => {
    const now = new Date('2026-12-23T10:00:00Z');
    const { quota } = make(now);
    for (let i = 0; i < 10; i++) await quota.consume('u1', 'coach_chat');
    const err = await quota.consume('u1', 'coach_chat').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(429);
    expect((err as AppError).code).toBe('AI_QUOTA_EXCEEDED');
    expect((err as AppError).headers).toEqual({
      'Retry-After': String(14 * 3600),
      'AI-Quota-Reset': '2026-12-24T00:00:00.000Z',
    });
    // The refused use was not counted.
    const status = await quota.status('u1');
    expect(status.quotas.find((q) => q.feature === 'coach_chat')).toMatchObject({
      used: 10,
      remaining: 0,
      limit: 10,
    });
    // Another user is unaffected.
    await expect(quota.consume('u2', 'coach_chat')).resolves.toBeUndefined();
  });

  it('free users share one AI plan a week across meal and workout plans; refunds give it back', async () => {
    const { quota } = make(new Date('2026-12-23T10:00:00Z'));
    await quota.consume('u1', 'meal_plan');
    await expect(quota.consume('u1', 'workout_plan')).rejects.toMatchObject({ status: 429 });
    await quota.refund('u1', 'meal_plan');
    await expect(quota.consume('u1', 'workout_plan')).resolves.toBeUndefined();
  });

  it('premium: 4 meal plans and 1 workout plan a week; chats capped daily and monthly', async () => {
    const { quota, store } = make(new Date('2026-12-23T10:00:00Z'), 'premium');
    for (let i = 0; i < 4; i++) await quota.consume('u1', 'meal_plan');
    await expect(quota.consume('u1', 'meal_plan')).rejects.toMatchObject({ status: 429 });
    await quota.consume('u1', 'workout_plan');
    await expect(quota.consume('u1', 'workout_plan')).rejects.toMatchObject({ status: 429 });
    // 399 chats used this month (on earlier days): one more today is fine, the next is not.
    store.values.set('t:ai:quota:u1:chat:m2026-12', 399);
    await quota.consume('u1', 'coach_chat');
    const err = (await quota.consume('u1', 'coach_chat').catch((e: unknown) => e)) as AppError;
    expect(err.headers?.['AI-Quota-Reset']).toBe('2027-01-01T00:00:00.000Z');
    expect(AI_QUOTAS.premium.coach_chat).toHaveLength(2);
  });

  it('a new week resets the plan allowance', async () => {
    const store = new MemoryAiCounterStore();
    let now = new Date('2026-12-27T20:00:00Z');
    const quota = new AiQuotaService({ store, prefix: 't', now: () => now });
    await quota.consume('u1', 'meal_plan');
    await expect(quota.consume('u1', 'meal_plan')).rejects.toMatchObject({ status: 429 });
    now = new Date('2026-12-28T00:00:01Z');
    await expect(quota.consume('u1', 'meal_plan')).resolves.toBeUndefined();
  });
});

describe('daily budget breaker', () => {
  it('trips at the budget and resets the next UTC day', async () => {
    const store = new MemoryAiCounterStore();
    let now = new Date('2026-12-23T23:00:00Z');
    const budget = new AiBudget({ store, prefix: 't', dailyBudgetUsd: 0.01, now: () => now });
    expect(budget.dailyBudgetMicroUsd).toBe(10_000);
    await budget.add(9_999);
    expect(await budget.exhausted()).toBe(false);
    await budget.add(1);
    expect(await budget.exhausted()).toBe(true);
    expect(budget.resetAt()).toEqual(new Date('2026-12-24T00:00:00Z'));
    now = new Date('2026-12-24T00:00:00Z');
    expect(await budget.exhausted()).toBe(false);
  });

  it('a zero budget means no AI at all', async () => {
    const budget = new AiBudget({
      store: new MemoryAiCounterStore(),
      prefix: 't',
      dailyBudgetUsd: 0,
    });
    expect(await budget.exhausted()).toBe(true);
  });
});
