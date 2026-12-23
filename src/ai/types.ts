import type { z } from 'zod';

/**
 * Provider-independent AI interfaces. Business code talks to `AiService`, which talks to an
 * `AiProvider`; only `claude.provider.ts` knows about the Anthropic SDK.
 */

export const AI_FEATURES = ['meal_plan', 'workout_plan', 'coach_chat'] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

export type AiEffort = 'low' | 'medium' | 'high';

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export const ZERO_USAGE: AiUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

/** A block of text in a message. `cache` marks the end of a stable prefix worth caching. */
export interface AiTextPart {
  text: string;
  cache?: boolean;
}

export interface AiMessage {
  role: 'user' | 'assistant';
  content: AiTextPart[];
}

interface BaseRequest {
  feature: AiFeature;
  model: string;
  /** Stable instructions; always sent as a cacheable prefix. */
  system: string;
  /** Must end with a user message (no assistant prefill). */
  messages: AiMessage[];
  maxTokens: number;
  effort?: AiEffort;
  /** For the ledger only; never sent to the provider. */
  userId: string;
}

export interface StructuredRequest<T> extends BaseRequest {
  schema: z.ZodType<T>;
  /**
   * Let the provider retry a policy decline on its recommended substitute model (Claude:
   * server-side fallback). Only for models that support it; see docs/ai.md.
   */
  serverFallback?: boolean;
}

export interface StructuredResult<T> {
  data: T;
  usage: AiUsage;
  /** The model that produced the answer (may differ from the request after a fallback). */
  model: string;
  stopReason: string;
}

export type ChatRequest = BaseRequest;

/** Chat stream events. Tool calls will be added as further variants. */
export type ChatEvent =
  | { type: 'text'; text: string }
  | {
      type: 'done';
      usage: AiUsage;
      model: string;
      stopReason: string;
      /** Set when the provider declined (stopReason "refusal"); partial text must be discarded. */
      refusalCategory: string | null;
    };

export const AI_FAILURE_REASONS = [
  'not_configured',
  'budget_exhausted',
  'refused',
  'max_tokens',
  'invalid_output',
  'timeout',
  'rate_limited',
  'provider_error',
] as const;
export type AiFailureReason = (typeof AI_FAILURE_REASONS)[number];

/** Every provider failure is one of these; usage is set when tokens were spent. */
export class AiCallError extends Error {
  override readonly name: string = 'AiCallError';
  readonly reason: AiFailureReason;
  readonly usage: AiUsage | undefined;
  readonly model: string | undefined;
  readonly stopReason: string | undefined;
  readonly refusalCategory: string | null;

  constructor(
    reason: AiFailureReason,
    opts: {
      message?: string;
      usage?: AiUsage;
      model?: string;
      stopReason?: string;
      refusalCategory?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(opts.message ?? `AI call failed: ${reason}`, { cause: opts.cause });
    this.reason = reason;
    this.usage = opts.usage;
    this.model = opts.model;
    this.stopReason = opts.stopReason;
    this.refusalCategory = opts.refusalCategory ?? null;
  }
}

/** AI is switched off (no API key configured). */
export class AiUnavailableError extends AiCallError {
  override readonly name = 'AiUnavailableError';
  constructor() {
    super('not_configured', { message: 'AI is not configured (no provider API key).' });
  }
}

export interface AiProvider {
  readonly id: string;
  /** False when calls can never succeed (no credentials); callers then use fallbacks. */
  readonly configured: boolean;
  generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>>;
  streamChat(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent>;
}
