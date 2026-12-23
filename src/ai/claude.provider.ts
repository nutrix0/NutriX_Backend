import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import {
  AiCallError,
  type AiMessage,
  type AiProvider,
  type AiUsage,
  type ChatEvent,
  type ChatRequest,
  type StructuredRequest,
  type StructuredResult,
} from './types.js';

/** Beta header for server-side fallback with `fallbacks: "default"`. */
export const SERVER_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export interface ClaudeProviderOptions {
  apiKey: string;
  /** Per-request timeout (SDK option). */
  timeoutMs: number;
  /** SDK retries for connection errors, 408/409/429 and 5xx (with backoff). */
  maxRetries: number;
  /** For tests of the adapter itself; production builds the client from the key. */
  client?: Anthropic;
}

const EPHEMERAL = { type: 'ephemeral' } as const;

interface RawUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export const usageOf = (u: RawUsage): AiUsage => ({
  inputTokens: u.input_tokens,
  outputTokens: u.output_tokens,
  cacheCreationInputTokens: u.cache_creation_input_tokens ?? 0,
  cacheReadInputTokens: u.cache_read_input_tokens ?? 0,
});

/** `stop_details.category` on refusals (informational; can be null even on a refusal). */
export function refusalCategoryOf(details: object | null | undefined): string | null {
  if (!details || !('category' in details)) return null;
  return typeof details.category === 'string' ? details.category : null;
}

/** Maps SDK errors (most specific first) onto provider-independent reasons. */
export function mapClaudeError(err: unknown): AiCallError {
  if (err instanceof AiCallError) return err;
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new AiCallError('timeout', { cause: err });
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AiCallError('rate_limited', { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    // Message only: SDK errors can carry request details; never the key.
    return new AiCallError('provider_error', {
      message: `Anthropic API error ${err.status ?? 'connection'}: ${err.message}`,
      cause: err,
    });
  }
  return new AiCallError('provider_error', {
    message: err instanceof Error ? err.message : 'unknown provider error',
    cause: err,
  });
}

/**
 * Claude adapter (official SDK). Structured outputs use `output_config.format` built from the
 * request's Zod schema; the system prompt (and any message part marked `cache`) is a prompt
 * cache breakpoint; refusals and max_tokens stops are reported as typed failures.
 */
export class ClaudeProvider implements AiProvider {
  readonly id = 'anthropic';
  readonly configured = true;
  private readonly client: Anthropic;

  constructor(opts: ClaudeProviderOptions) {
    this.client =
      opts.client ??
      new Anthropic({ apiKey: opts.apiKey, timeout: opts.timeoutMs, maxRetries: opts.maxRetries });
  }

  private static system(text: string) {
    return [{ type: 'text' as const, text, cache_control: EPHEMERAL }];
  }

  private static messages(messages: readonly AiMessage[]) {
    return messages.map((m) => ({
      role: m.role,
      content: m.content.map((part) => ({
        type: 'text' as const,
        text: part.text,
        ...(part.cache ? { cache_control: EPHEMERAL } : {}),
      })),
    }));
  }

  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    let response: {
      model: string;
      stop_reason: string | null;
      stop_details?: object | null;
      usage: RawUsage;
      content: readonly { type: string; text?: string }[];
    };
    try {
      if (req.serverFallback) {
        // Escalation route: a policy decline is retried server-side on the model Anthropic
        // recommends for that category (beta; Sonnet 5.5 takes the "default" form).
        response = await this.client.beta.messages.create({
          model: req.model,
          max_tokens: req.maxTokens,
          system: ClaudeProvider.system(req.system),
          messages: ClaudeProvider.messages(req.messages),
          output_config: {
            format: betaZodOutputFormat(req.schema),
            ...(req.effort ? { effort: req.effort } : {}),
          },
          betas: [SERVER_FALLBACK_BETA],
          fallbacks: 'default',
        });
      } else {
        response = await this.client.messages.create({
          model: req.model,
          max_tokens: req.maxTokens,
          system: ClaudeProvider.system(req.system),
          messages: ClaudeProvider.messages(req.messages),
          output_config: {
            format: zodOutputFormat(req.schema),
            ...(req.effort ? { effort: req.effort } : {}),
          },
        });
      }
    } catch (err) {
      throw mapClaudeError(err);
    }

    const usage = usageOf(response.usage);
    const stopReason = response.stop_reason ?? 'end_turn';
    // Branch on stop_reason before reading content.
    if (stopReason === 'refusal') {
      throw new AiCallError('refused', {
        usage,
        model: response.model,
        stopReason,
        refusalCategory: refusalCategoryOf(response.stop_details),
      });
    }
    if (stopReason === 'max_tokens') {
      throw new AiCallError('max_tokens', { usage, model: response.model, stopReason });
    }
    // Content blocks are selected by type (adaptive thinking can add thinking blocks first).
    const text = response.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new AiCallError('invalid_output', {
        message: 'structured output was not JSON',
        usage,
        model: response.model,
        stopReason,
        cause,
      });
    }
    const parsed = req.schema.safeParse(json);
    if (!parsed.success) {
      throw new AiCallError('invalid_output', {
        message: `structured output failed the schema: ${parsed.error.message}`,
        usage,
        model: response.model,
        stopReason,
      });
    }
    return { data: parsed.data, usage, model: response.model, stopReason };
  }

  async *streamChat(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    try {
      const stream = this.client.messages.stream(
        {
          model: req.model,
          max_tokens: req.maxTokens,
          system: ClaudeProvider.system(req.system),
          messages: ClaudeProvider.messages(req.messages),
          ...(req.effort ? { output_config: { effort: req.effort } } : {}),
        },
        signal ? { signal } : undefined,
      );
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield { type: 'text', text: event.delta.text };
        }
      }
      const final = await stream.finalMessage();
      yield {
        type: 'done',
        usage: usageOf(final.usage),
        model: final.model,
        stopReason: final.stop_reason ?? 'end_turn',
        refusalCategory: refusalCategoryOf(final.stop_details),
      };
    } catch (err) {
      throw mapClaudeError(err);
    }
  }
}
