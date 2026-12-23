import { Types } from 'mongoose';
import type { Logger } from '../core/logger.js';
import type { AiBudget } from './budget.js';
import { costMicroUsd, type ModelPrice } from './prices.js';
import {
  AiCallError,
  AiUnavailableError,
  ZERO_USAGE,
  type AiProvider,
  type AiUsage,
  type ChatEvent,
  type ChatRequest,
  type StructuredRequest,
  type StructuredResult,
} from './types.js';
import type { AiOutcome, AiUsageModel } from './usage.model.js';

export type AiUnavailableReason = 'not_configured' | 'budget_exhausted';

export interface AiRuntimeSettings {
  killSwitch(): Promise<boolean>;
  /** Synchronous (cached) price table, or undefined for the built-in one. */
  prices(): Readonly<Record<string, ModelPrice>> | undefined;
  resolveModel(model: string): Promise<string>;
}

export interface AiCallMeta {
  promptVersion: string;
  jobId?: string;
  /** e.g. initial, repair, escalation. */
  attempt?: string;
  /** What the call was for (a coach reply's message id), stored on the ledger row. */
  refId?: string;
}

/**
 * The only entry point business code uses for model calls. Checks that AI is configured and
 * within today's budget, then meters every call (ledger row + spend counter), success or not.
 */
export class AiService {
  constructor(
    private readonly deps: {
      provider: AiProvider;
      budget: AiBudget;
      ledger: AiUsageModel;
      logger: Logger;
      /** Admin settings: kill switch, prices and model routing (ai.* in system config). */
      settings?: AiRuntimeSettings;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  get configured(): boolean {
    return this.deps.provider.configured;
  }

  /** Why AI can't be used right now, or null when it can. */
  async unavailableReason(): Promise<AiUnavailableReason | null> {
    if (!this.deps.provider.configured) return 'not_configured';
    // The admin kill switch makes AI behave exactly as if it weren't configured.
    if (await this.deps.settings?.killSwitch()) return 'not_configured';
    if (await this.deps.budget.exhausted()) return 'budget_exhausted';
    return null;
  }

  /** Applies the admin model routing (default/escalation model swap). */
  private async routed<R extends { model: string }>(req: R): Promise<R> {
    const model = this.deps.settings ? await this.deps.settings.resolveModel(req.model) : req.model;
    return model === req.model ? req : { ...req, model };
  }

  private async gate(): Promise<void> {
    const reason = await this.unavailableReason();
    if (reason === 'not_configured') throw new AiUnavailableError();
    if (reason === 'budget_exhausted') {
      throw new AiCallError('budget_exhausted', { message: 'daily AI budget used up' });
    }
  }

  private async meter(entry: {
    userId: string;
    feature: StructuredRequest<unknown>['feature'];
    requestedModel: string;
    model: string;
    meta: AiCallMeta;
    outcome: AiOutcome;
    usage: AiUsage;
    stopReason?: string | undefined;
    refusalCategory?: string | null | undefined;
    startedAt: number;
  }): Promise<number> {
    const cost = costMicroUsd(entry.model, entry.usage, this.deps.settings?.prices());
    try {
      await this.deps.budget.add(cost);
      await this.deps.ledger.create({
        userId: new Types.ObjectId(entry.userId),
        feature: entry.feature,
        requestedModel: entry.requestedModel,
        model: entry.model,
        promptVersion: entry.meta.promptVersion,
        ...(entry.meta.jobId ? { jobId: new Types.ObjectId(entry.meta.jobId) } : {}),
        ...(entry.meta.attempt ? { attempt: entry.meta.attempt } : {}),
        ...(entry.meta.refId ? { refId: new Types.ObjectId(entry.meta.refId) } : {}),
        outcome: entry.outcome,
        ...(entry.stopReason ? { stopReason: entry.stopReason } : {}),
        ...(entry.refusalCategory ? { refusalCategory: entry.refusalCategory } : {}),
        ...entry.usage,
        costMicroUsd: cost,
        latencyMs: Math.max(0, this.now().getTime() - entry.startedAt),
        createdAt: this.now(),
      });
    } catch (err) {
      // Metering must not turn a good answer into an error; the spend counter is the guard.
      this.deps.logger.error({ err, feature: entry.feature }, 'ai usage not recorded');
    }
    return cost;
  }

  async generate<T>(input: StructuredRequest<T>, meta: AiCallMeta): Promise<StructuredResult<T>> {
    await this.gate();
    const req = await this.routed(input);
    const startedAt = this.now().getTime();
    try {
      const result = await this.deps.provider.generateStructured(req);
      await this.meter({
        userId: req.userId,
        feature: req.feature,
        requestedModel: req.model,
        model: result.model,
        meta,
        outcome: 'ok',
        usage: result.usage,
        stopReason: result.stopReason,
        startedAt,
      });
      return result;
    } catch (err) {
      const failure =
        err instanceof AiCallError ? err : new AiCallError('provider_error', { cause: err });
      await this.meter({
        userId: req.userId,
        feature: req.feature,
        requestedModel: req.model,
        model: failure.model ?? req.model,
        meta,
        outcome: failure.reason,
        usage: failure.usage ?? ZERO_USAGE,
        stopReason: failure.stopReason,
        refusalCategory: failure.refusalCategory,
        startedAt,
      });
      throw failure;
    }
  }

  /** Streams a chat answer; the final `done` event is metered like any other call. */
  async *chat(
    input: ChatRequest,
    meta: AiCallMeta,
    signal?: AbortSignal,
  ): AsyncIterable<ChatEvent> {
    await this.gate();
    const req = await this.routed(input);
    const startedAt = this.now().getTime();
    let finished = false;
    try {
      for await (const event of this.deps.provider.streamChat(req, signal)) {
        if (event.type === 'done') {
          finished = true;
          await this.meter({
            userId: req.userId,
            feature: req.feature,
            requestedModel: req.model,
            model: event.model,
            meta,
            outcome: event.stopReason === 'refusal' ? 'refused' : 'ok',
            usage: event.usage,
            stopReason: event.stopReason,
            refusalCategory: event.refusalCategory,
            startedAt,
          });
        }
        yield event;
      }
    } catch (err) {
      const failure =
        err instanceof AiCallError ? err : new AiCallError('provider_error', { cause: err });
      if (!finished) {
        await this.meter({
          userId: req.userId,
          feature: req.feature,
          requestedModel: req.model,
          model: failure.model ?? req.model,
          meta,
          outcome: failure.reason,
          usage: failure.usage ?? ZERO_USAGE,
          startedAt,
        });
      }
      throw failure;
    }
  }
}
