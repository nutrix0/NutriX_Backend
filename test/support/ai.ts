import type { AiCounterStore } from '../../src/ai/counters.js';
import type { AiJobQueue } from '../../src/ai/generation/job-queue.js';
import {
  AiCallError,
  type AiFailureReason,
  type AiProvider,
  type AiUsage,
  type ChatEvent,
  type ChatPart,
  type ChatRequest,
  type StructuredRequest,
  type StructuredResult,
} from '../../src/ai/types.js';

/** In-memory counters (expiry is ignored; tests control time through keys). */
export class MemoryAiCounterStore implements AiCounterStore {
  readonly values = new Map<string, number>();
  readonly expiries = new Map<string, Date>();

  add(keys: readonly { key: string; expireAt: Date }[], by: number): Promise<number[]> {
    return Promise.resolve(
      keys.map((k) => {
        const value = (this.values.get(k.key) ?? 0) + by;
        this.values.set(k.key, value);
        this.expiries.set(k.key, k.expireAt);
        return value;
      }),
    );
  }

  get(keys: readonly string[]): Promise<number[]> {
    return Promise.resolve(keys.map((k) => this.values.get(k) ?? 0));
  }
}

export type ScriptStep =
  | { data: unknown; model?: string; usage?: Partial<AiUsage> }
  | { refuse: string | null; usage?: Partial<AiUsage> }
  | {
      fail: Exclude<AiFailureReason, 'refused' | 'not_configured' | 'budget_exhausted'>;
      usage?: Partial<AiUsage>;
    }
  | {
      /** Text deltas, then (with `tools`) tool calls and stopReason "tool_use". */
      chat: string[];
      tools?: { name: string; input: unknown; id?: string }[];
      stopReason?: 'end_turn' | 'max_tokens';
      usage?: Partial<AiUsage>;
    };

export type ScriptEntry =
  ScriptStep | ((req: StructuredRequest<unknown> | ChatRequest) => ScriptStep);

export const SCRIPT_USAGE: AiUsage = {
  inputTokens: 2_000,
  outputTokens: 1_000,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

/**
 * A provider that replays scripted answers in order and records every request. Structured
 * answers are validated against the request's schema exactly like the real adapter does.
 */
export class ScriptedProvider implements AiProvider {
  readonly id = 'scripted';
  readonly configured = true;
  readonly calls: (StructuredRequest<unknown> | ChatRequest)[] = [];
  private readonly script: ScriptEntry[];

  constructor(script: ScriptEntry[] = []) {
    this.script = [...script];
  }

  push(...entries: ScriptEntry[]) {
    this.script.push(...entries);
  }

  get remaining() {
    return this.script.length;
  }

  private next(req: StructuredRequest<unknown> | ChatRequest): ScriptStep {
    this.calls.push(req);
    const entry = this.script.shift();
    if (!entry)
      throw new Error(`ScriptedProvider: no scripted answer for call ${String(this.calls.length)}`);
    return typeof entry === 'function' ? entry(req) : entry;
  }

  generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const step = this.next(req);
    const usage = { ...SCRIPT_USAGE, ...step.usage };
    if ('refuse' in step) {
      return Promise.reject(
        new AiCallError('refused', {
          usage,
          model: req.model,
          stopReason: 'refusal',
          refusalCategory: step.refuse,
        }),
      );
    }
    if ('fail' in step)
      return Promise.reject(new AiCallError(step.fail, { usage, model: req.model }));
    if ('chat' in step) throw new Error('ScriptedProvider: chat step used for a structured call');
    const parsed = req.schema.safeParse(step.data);
    if (!parsed.success) {
      return Promise.reject(
        new AiCallError('invalid_output', { usage, model: req.model, stopReason: 'end_turn' }),
      );
    }
    return Promise.resolve({
      data: parsed.data,
      usage,
      model: step.model ?? req.model,
      stopReason: 'end_turn',
    });
  }

  async *streamChat(req: ChatRequest): AsyncIterable<ChatEvent> {
    const step = this.next(req);
    const usage = { ...SCRIPT_USAGE, ...step.usage };
    if ('fail' in step) throw new AiCallError(step.fail, { usage, model: req.model });
    if ('refuse' in step) {
      yield {
        type: 'done',
        usage,
        model: req.model,
        stopReason: 'refusal',
        refusalCategory: step.refuse,
        content: [],
      };
      return;
    }
    if (!('chat' in step)) throw new Error('ScriptedProvider: structured step used for chat');
    for (const text of step.chat) {
      await Promise.resolve();
      yield { type: 'text', text };
    }
    const content: ChatPart[] = step.chat.length
      ? [{ type: 'text', text: step.chat.join('') }]
      : [];
    const calls = (step.tools ?? []).map((t, i) => ({
      type: 'tool_use' as const,
      id: t.id ?? `toolu_${String(this.calls.length)}_${String(i)}`,
      name: t.name,
      input: t.input,
    }));
    const stopReason = calls.length ? 'tool_use' : (step.stopReason ?? 'end_turn');
    if (stopReason === 'tool_use') for (const call of calls) yield call;
    content.push(...calls);
    yield { type: 'done', usage, model: req.model, stopReason, refusalCategory: null, content };
  }
}

/** Collects job ids; the test decides when the "worker" runs them. */
export class ManualAiJobQueue implements AiJobQueue {
  readonly ids: string[] = [];
  fail = false;

  enqueue(jobId: string): Promise<void> {
    if (this.fail) return Promise.reject(new Error('queue down'));
    this.ids.push(jobId);
    return Promise.resolve();
  }

  /** Runs every queued job through `run` (the worker's processor). */
  async drain(run: (jobId: string) => Promise<void>): Promise<void> {
    while (this.ids.length) {
      const id = this.ids.shift();
      if (id) await run(id);
    }
  }
}
