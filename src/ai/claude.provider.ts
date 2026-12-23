import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import {
  AiCallError,
  type AiMessage,
  type AiProvider,
  type AiUsage,
  type ChatEvent,
  type ChatMessage,
  type ChatRequest,
  type ChatTool,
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

  /** JSON schema of a tool's input (draft 2020-12, without `$schema`). */
  static toolSchema(input: z.ZodType): Anthropic.Tool.InputSchema {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(input, { io: 'input' }) as Record<
      string,
      unknown
    >;
    return { ...schema, type: 'object' };
  }

  private static tools(tools: readonly ChatTool[]): Anthropic.Tool[] {
    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: ClaudeProvider.toolSchema(t.input),
      // Streamed requests with client tools: inputs stream as generated; the caller validates.
      eager_input_streaming: true,
    }));
  }

  private static chatMessages(messages: readonly ChatMessage[]): Anthropic.MessageParam[] {
    return messages.map((m) => ({
      role: m.role,
      content: m.content.flatMap((part): Anthropic.ContentBlockParam[] => {
        switch (part.type) {
          case 'text':
            return [
              {
                type: 'text',
                text: part.text,
                ...(part.cache ? { cache_control: EPHEMERAL } : {}),
              },
            ];
          case 'tool_use':
            return [{ type: 'tool_use', id: part.id, name: part.name, input: part.input }];
          case 'tool_result':
            return [
              {
                type: 'tool_result',
                tool_use_id: part.toolUseId,
                content: part.content,
                ...(part.isError ? { is_error: true } : {}),
              },
            ];
          case 'opaque':
            // Blocks from this provider's own responses go back unchanged (thinking included).
            return part.provider === 'anthropic' ? [part.block as Anthropic.ContentBlockParam] : [];
        }
      }),
    }));
  }

  async *streamChat(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    try {
      const stream = this.client.messages.stream(
        {
          model: req.model,
          max_tokens: req.maxTokens,
          system: [
            ...ClaudeProvider.system(req.system),
            ...(req.context ? [{ type: 'text' as const, text: req.context }] : []),
          ],
          messages: ClaudeProvider.chatMessages(req.messages),
          ...(req.tools?.length
            ? { tools: ClaudeProvider.tools(req.tools), tool_choice: { type: 'auto' as const } }
            : {}),
          ...(req.effort ? { output_config: { effort: req.effort } } : {}),
        },
        signal ? { signal } : undefined,
      );
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield { type: 'text', text: event.delta.text };
        }
      }
      // Rejects when a streamed tool input is not JSON at all (mapped to provider_error).
      const final = await stream.finalMessage();
      const stopReason = final.stop_reason ?? 'end_turn';
      // A refusal or max_tokens can cut a tool call off mid-input: never hand those out.
      if (stopReason === 'tool_use') {
        for (const block of final.content) {
          if (block.type === 'tool_use') {
            yield { type: 'tool_use', id: block.id, name: block.name, input: block.input };
          }
        }
      }
      yield {
        type: 'done',
        usage: usageOf(final.usage),
        model: final.model,
        stopReason,
        refusalCategory: refusalCategoryOf(final.stop_details),
        content: final.content.map((block) => ({ type: 'opaque', provider: 'anthropic', block })),
      };
    } catch (err) {
      throw mapClaudeError(err);
    }
  }
}
