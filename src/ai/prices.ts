import type { AiUsage } from './types.js';

/**
 * List prices in micro-USD per million tokens (so $0.10/MTok = 100_000). Anthropic first-party
 * rates as of 2026-11; re-check before launch (https://platform.claude.com/docs/en/about-claude/pricing).
 * Cache writes are the 5-minute rate (1.25× input).
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Higher rate card for long prompts (Haiku 5.5: prompts over 100K tokens). */
  longContext?: {
    aboveInputTokens: number;
    input: number;
    output: number;
    cacheWrite: number;
    cacheRead: number;
  };
}

const usd = (perMTok: number) => Math.round(perMTok * 1_000_000);

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-haiku-5-5': {
    input: usd(0.1),
    output: usd(0.5),
    cacheWrite: usd(0.125),
    cacheRead: usd(0.01),
    longContext: {
      aboveInputTokens: 100_000,
      input: usd(0.5),
      output: usd(2.5),
      cacheWrite: usd(0.625),
      cacheRead: usd(0.05),
    },
  },
  'claude-sonnet-5-5': {
    input: usd(2),
    output: usd(10),
    cacheWrite: usd(2.5),
    cacheRead: usd(0.1),
  },
  // Server-side fallback target for some Sonnet 5.5 declines.
  'claude-sonnet-5': { input: usd(2), output: usd(10), cacheWrite: usd(2.5), cacheRead: usd(0.2) },
  'claude-opus-5-5': { input: usd(4), output: usd(20), cacheWrite: usd(5), cacheRead: usd(0.2) },
};

/** Unknown models are charged at the most expensive known rate so the budget errs on the safe side. */
export const UNKNOWN_MODEL_PRICE: ModelPrice = MODEL_PRICES['claude-opus-5-5'] as ModelPrice;

/** `prices` overrides the built-in table (admin settings: ai.prices). */
export function priceOf(model: string, prices?: Readonly<Record<string, ModelPrice>>): ModelPrice {
  if (prices) {
    const known = Object.values(prices);
    const priciest = known.reduce<ModelPrice | undefined>(
      (max, p) => (!max || p.output > max.output ? p : max),
      undefined,
    );
    return prices[model] ?? priciest ?? UNKNOWN_MODEL_PRICE;
  }
  return MODEL_PRICES[model] ?? UNKNOWN_MODEL_PRICE;
}

/** Cost of one call in micro-USD, rounded up. */
export function costMicroUsd(
  model: string,
  usage: AiUsage,
  prices?: Readonly<Record<string, ModelPrice>>,
): number {
  const base = priceOf(model, prices);
  const prompt = usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
  const rate =
    base.longContext && prompt > base.longContext.aboveInputTokens ? base.longContext : base;
  const total =
    usage.inputTokens * rate.input +
    usage.outputTokens * rate.output +
    usage.cacheCreationInputTokens * rate.cacheWrite +
    usage.cacheReadInputTokens * rate.cacheRead;
  return Math.ceil(total / 1_000_000);
}
