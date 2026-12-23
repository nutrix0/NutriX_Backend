import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClaudeProvider, SERVER_FALLBACK_BETA } from '../../src/ai/claude.provider.js';
import { AiCallError } from '../../src/ai/types.js';

/**
 * The adapter against the real SDK with a fake `fetch`: checks the exact request it sends
 * (prompt caching, structured outputs, fallback beta) and how responses map to results.
 * Nothing leaves the process and no key is used.
 */
interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function fakeClient(respond: (req: Captured) => { status?: number; json?: unknown; sse?: string }) {
  const calls: Captured[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
    const req: Captured = {
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init?.headers),
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
    };
    calls.push(req);
    const out = respond(req);
    if (out.sse !== undefined) {
      return Promise.resolve(
        new Response(out.sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify(out.json), {
        status: out.status ?? 200,
        headers: { 'content-type': 'application/json', 'request-id': 'req_test' },
      }),
    );
  };
  const client = new Anthropic({ apiKey: 'test-key-not-real', fetch: fetchImpl, maxRetries: 0 });
  return { client, calls };
}

const message = (over: Record<string, unknown>) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [],
  stop_reason: 'end_turn',
  stop_sequence: null,
  stop_details: null,
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 900,
  },
  ...over,
});

const Schema = z.object({ answer: z.number() });
const request = {
  feature: 'meal_plan' as const,
  model: 'claude-haiku-5-5',
  system: 'You are a test.',
  messages: [
    {
      role: 'user' as const,
      content: [{ text: '<catalogue>…</catalogue>', cache: true }, { text: 'Plan it.' }],
    },
  ],
  schema: Schema,
  maxTokens: 1_000,
  effort: 'medium' as const,
  userId: 'u1',
};

const chatRequest = {
  feature: 'coach_chat' as const,
  model: 'claude-haiku-5-5',
  system: 'You are a test coach.',
  messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hi' }] }],
  maxTokens: 500,
  userId: 'u1',
};

const toSse = (events: readonly (readonly [string, unknown])[]) =>
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');

describe('ClaudeProvider', () => {
  it('sends a cached system prompt, cache breakpoints and a structured output format', async () => {
    const { client, calls } = fakeClient(() => ({
      json: message({
        content: [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'text', text: '{"answer":42}' },
        ],
      }),
    }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    const result = await provider.generateStructured(request);

    expect(result).toEqual({
      data: { answer: 42 },
      model: 'claude-haiku-5-5',
      stopReason: 'end_turn',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 900,
      },
    });
    const [call] = calls;
    expect(call!.url).toMatch(/\/v1\/messages$/);
    expect(call!.headers.get('anthropic-beta')).toBeNull();
    expect(call!.body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 1_000,
      system: [{ type: 'text', text: 'You are a test.', cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<catalogue>…</catalogue>',
              cache_control: { type: 'ephemeral' },
            },
            { type: 'text', text: 'Plan it.' },
          ],
        },
      ],
      output_config: { effort: 'medium', format: { type: 'json_schema' } },
    });
    const format = (call!.body.output_config as { format: { schema: { properties: object } } })
      .format;
    expect(Object.keys(format.schema.properties)).toEqual(['answer']);
    expect(call!.body).not.toHaveProperty('fallbacks');
    expect(call!.body).not.toHaveProperty('temperature');
  });

  it('escalation calls use the beta endpoint with server-side fallback "default"', async () => {
    const { client, calls } = fakeClient(() => ({
      json: message({
        model: 'claude-sonnet-5',
        content: [{ type: 'text', text: '{"answer":1}' }],
      }),
    }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    const result = await provider.generateStructured({
      ...request,
      model: 'claude-sonnet-5-5',
      serverFallback: true,
    });
    // The served model is reported (here: the fallback model).
    expect(result.model).toBe('claude-sonnet-5');
    expect(calls[0]!.url).toMatch(/\/v1\/messages(\?beta=true)?$/);
    expect(calls[0]!.headers.get('anthropic-beta')).toContain(SERVER_FALLBACK_BETA);
    expect(calls[0]!.body).toMatchObject({ model: 'claude-sonnet-5-5', fallbacks: 'default' });
    expect(calls[0]!.body).not.toHaveProperty('betas');
  });

  it('maps refusals (with category), max_tokens and bad JSON to typed failures with usage', async () => {
    const answers = [
      message({
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'general_harms' },
      }),
      message({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"answ' }] }),
      message({ content: [{ type: 'text', text: '{"answer":"nope"}' }] }),
      message({ content: [{ type: 'text', text: 'not json' }] }),
    ];
    const { client } = fakeClient(() => ({ json: answers.shift() }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    const reasons: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const err = await provider.generateStructured(request).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AiCallError);
      const e = err as AiCallError;
      expect(e.usage?.inputTokens).toBe(100);
      reasons.push([e.reason, e.refusalCategory]);
    }
    expect(reasons).toEqual([
      ['refused', 'general_harms'],
      ['max_tokens', null],
      ['invalid_output', null],
      ['invalid_output', null],
    ]);
  });

  it('maps HTTP errors: 429 → rate_limited, 500 → provider_error', async () => {
    const statuses = [429, 500];
    const { client } = fakeClient(() => ({
      status: statuses.shift(),
      json: { type: 'error', error: { type: 'api_error', message: 'boom' } },
    }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    await expect(provider.generateStructured(request)).rejects.toMatchObject({
      reason: 'rate_limited',
    });
    await expect(provider.generateStructured(request)).rejects.toMatchObject({
      reason: 'provider_error',
    });
  });

  it('maps overload (529), 503 and timeouts to failures the caller falls back on', async () => {
    const statuses = [529, 503];
    const { client } = fakeClient(() => ({
      status: statuses.shift(),
      json: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    for (let i = 0; i < 2; i++) {
      await expect(provider.generateStructured(request)).rejects.toMatchObject({
        reason: 'provider_error',
      });
    }
    // A request that never answers is cut off by the SDK timeout, not left hanging.
    const never = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const hanging = new ClaudeProvider({
      apiKey: 'x',
      timeoutMs: 50,
      maxRetries: 0,
      client: new Anthropic({
        apiKey: 'test-key-not-real',
        fetch: never,
        timeout: 50,
        maxRetries: 0,
      }),
    });
    const started = Date.now();
    await expect(hanging.generateStructured(request)).rejects.toMatchObject({
      reason: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('streams chat text deltas and reports final usage', async () => {
    const events = [
      [
        'message_start',
        { type: 'message_start', message: message({ content: [], stop_reason: null }) },
      ],
      [
        'content_block_start',
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      ],
      [
        'content_block_delta',
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Namaste ' } },
      ],
      [
        'content_block_delta',
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Asha' } },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      [
        'message_delta',
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null },
          usage: { output_tokens: 7 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ] as const;
    const sse = events
      .map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      .join('');
    const { client, calls } = fakeClient(() => ({ sse }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    const out: unknown[] = [];
    for await (const ev of provider.streamChat(chatRequest)) out.push(ev);
    expect(out[0]).toEqual({ type: 'text', text: 'Namaste ' });
    expect(out[1]).toEqual({ type: 'text', text: 'Asha' });
    expect(out[2]).toMatchObject({ type: 'done', stopReason: 'end_turn', refusalCategory: null });
    expect((out[2] as { usage: { outputTokens: number } }).usage.outputTokens).toBe(7);
    expect(calls[0]!.body).toMatchObject({ stream: true });
    expect(calls[0]!.body.tools).toBeUndefined();
  });

  it('chat with tools: sends eager-streaming tool schemas, emits validated-later tool calls and the turn to replay', async () => {
    const sse = toSse([
      [
        'message_start',
        { type: 'message_start', message: message({ content: [], stop_reason: null }) },
      ],
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig' },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'search_foods', input: {} },
        },
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"q":"paneer"}' },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      [
        'message_delta',
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null, stop_details: null },
          usage: { output_tokens: 20 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const { client, calls } = fakeClient(() => ({ sse }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    const out: { type: string; [k: string]: unknown }[] = [];
    const tool = {
      name: 'search_foods',
      description: 'Search foods',
      input: z.object({ q: z.string().min(1), limit: z.number().int().max(8).optional() }),
    };
    for await (const ev of provider.streamChat({
      ...chatRequest,
      context: '<user_context>goal: weight_loss</user_context>',
      tools: [tool],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Paneer ideas?' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'opaque',
              provider: 'anthropic',
              block: { type: 'text', text: 'Let me look.' },
            },
            { type: 'tool_use', id: 'toolu_0', name: 'get_today', input: {} },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', toolUseId: 'toolu_0', content: '{}', isError: true }],
        },
      ],
    }))
      out.push(ev);
    expect(out.map((e) => e.type)).toEqual(['tool_use', 'done']);
    expect(out[0]).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'search_foods',
      input: { q: 'paneer' },
    });
    const done = out[1] as unknown as {
      stopReason: string;
      content: { type: string; block: { type: string } }[];
    };
    expect(done.stopReason).toBe('tool_use');
    expect(done.content.map((p) => p.block.type)).toEqual(['thinking', 'tool_use']);

    const body = calls[0]!.body as {
      system: { text: string; cache_control?: unknown }[];
      tools: Record<string, unknown>[];
      tool_choice: unknown;
      messages: { role: string; content: Record<string, unknown>[] }[];
    };
    expect(body.system).toHaveLength(2);
    expect(body.system[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.system[1]).toEqual({
      type: 'text',
      text: '<user_context>goal: weight_loss</user_context>',
    });
    expect(body.tool_choice).toEqual({ type: 'auto' });
    expect(body.tools[0]).toMatchObject({
      name: 'search_foods',
      eager_input_streaming: true,
      input_schema: { type: 'object', required: ['q'] },
    });
    expect(body.tools[0]!.input_schema).not.toHaveProperty('$schema');
    expect(body.messages[1]!.content).toEqual([
      { type: 'text', text: 'Let me look.' },
      { type: 'tool_use', id: 'toolu_0', name: 'get_today', input: {} },
    ]);
    expect(body.messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_0', content: '{}', is_error: true },
    ]);
  });

  it('never hands out tool calls from a turn cut off by max_tokens', async () => {
    const sse = toSse([
      [
        'message_start',
        { type: 'message_start', message: message({ content: [], stop_reason: null }) },
      ],
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'search_foods', input: {} },
        },
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"q":"pa' },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      [
        'message_delta',
        {
          type: 'message_delta',
          delta: { stop_reason: 'max_tokens', stop_sequence: null, stop_details: null },
          usage: { output_tokens: 500 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const { client } = fakeClient(() => ({ sse }));
    const provider = new ClaudeProvider({ apiKey: 'x', timeoutMs: 1_000, maxRetries: 0, client });
    const out: { type: string }[] = [];
    for await (const ev of provider.streamChat(chatRequest)) out.push(ev);
    expect(out.map((e) => e.type)).toEqual(['done']);
    expect(out[0]).toMatchObject({ stopReason: 'max_tokens' });
  });
});
