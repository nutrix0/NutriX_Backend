import { Types } from 'mongoose';
import type { AiService } from '../../ai/ai.service.js';
import { costMicroUsd } from '../../ai/prices.js';
import {
  COACH_FALLBACKS,
  COACH_PROMPT_VERSION,
  COACH_SYSTEM,
} from '../../ai/prompts/coach-chat.v1.js';
import type { AiQuotaService, QuotaView } from '../../ai/quota.js';
import { AiCallError, type ChatMessage, type ChatPart } from '../../ai/types.js';
import { windowOf } from '../../ai/windows.js';
import { AppError, ErrorCode, errors } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import type { Logger } from '../../core/logger.js';
import { screenMessage, type ScreenResult } from '../../engine/ai/safety-screen.js';
import type { ConsentService } from '../consents/consent.service.js';
import { buildCoachContext, type CoachContextDeps } from './coach-context.js';
import type { CoachMemoryService } from './coach-memory.service.js';
import {
  proposalView,
  type CoachProposalService,
  type ProposalView,
} from './coach-proposals.service.js';
import { COACH_TOOLS, CoachToolRunner, type CoachToolDeps } from './coach-tools.js';
import type {
  CoachConversationDoc,
  CoachConversationModel,
  CoachMessageDoc,
  CoachMessageModel,
  CoachProposalModel,
} from './coach.models.js';

/** Model calls per reply (the first answer plus tool rounds). */
export const MAX_TOOL_ROUNDS = 4;
/** Earlier messages sent with a turn: at most this many exchanges... */
export const HISTORY_MAX_EXCHANGES = 6;
/** ...and at most this many characters (about 3k tokens); the oldest go first. */
export const HISTORY_MAX_CHARS = 12_000;
export const REPLY_MAX_TOKENS = 1_500;
/** A pending message younger than this is still being answered (retries get 409). */
const PENDING_STALE_MS = 60_000;

export interface SendInput {
  clientMessageId: string;
  content: string;
}

export const conversationView = (c: CoachConversationDoc) => ({
  id: c._id.toHexString(),
  title: c.title,
  messageCount: c.messageCount,
  lastMessageAt: c.lastMessageAt,
  createdAt: c.createdAt,
});

export const messageView = (m: CoachMessageDoc) => ({
  id: m._id.toHexString(),
  conversationId: m.conversationId.toHexString(),
  role: m.role,
  content: m.content,
  status: m.status,
  clientMessageId: m.clientMessageId ?? null,
  replyTo: m.replyTo?.toHexString() ?? null,
  safety: m.safety ? { action: m.safety.action, category: m.safety.category } : null,
  proposalIds: (m.proposalIds ?? []).map((id) => id.toHexString()),
  note: m.note ?? null,
  createdAt: m.createdAt,
});
export type MessageView = ReturnType<typeof messageView>;

export interface CoachReply {
  userMessage: MessageView;
  message: MessageView;
  proposals: ProposalView[];
  /** Set when the safety screen answered (no model call). Both languages of the fixed text. */
  safety: {
    action: 'escalate' | 'refuse';
    category: string;
    response: { en: string; hi: string };
  } | null;
  usage: { calls: number; inputTokens: number; outputTokens: number } | null;
  /** The tightest coach_chat allowance after this reply. */
  quota: QuotaView | null;
  replayed: boolean;
}

export type CoachEvent =
  | { event: 'delta'; data: { text: string } }
  | { event: 'tool'; data: { id: string; name: string; ok: boolean } }
  | { event: 'proposal'; data: ProposalView }
  | { event: 'done'; data: CoachReply }
  | {
      event: 'error';
      data: { code: 'AI_UNAVAILABLE'; reason: string; detail: string; retryable: boolean };
    };

/** A checked request; `events` streams the reply and never throws. */
export interface CoachTurn {
  events(signal?: AbortSignal): AsyncGenerator<CoachEvent>;
}

export interface CoachServiceDeps {
  conversations: CoachConversationModel;
  messages: CoachMessageModel;
  proposalModel: CoachProposalModel;
  ai: AiService;
  quota: AiQuotaService;
  consents: ConsentService;
  proposals: CoachProposalService;
  memories: CoachMemoryService;
  tools: Omit<CoachToolDeps, 'proposals'>;
  context: CoachContextDeps;
  aiModel: string;
  logger: Logger;
  now?: () => Date;
}

function encodeCursor(at: Date, id: Types.ObjectId) {
  return Buffer.from(`${String(at.getTime())}.${id.toHexString()}`).toString('base64url');
}

function decodeCursor(cursor: string): { at: Date; id: Types.ObjectId } {
  const [ms, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
  const at = new Date(Number(ms));
  if (!id || !Types.ObjectId.isValid(id) || Number.isNaN(at.getTime())) {
    throw errors.validation([{ path: 'query.cursor', message: 'invalid cursor' }]);
  }
  return { at, id: new Types.ObjectId(id) };
}

const titleFrom = (text: string) => {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
};

/**
 * The AI coach: conversations, the safety screen, and the streamed reply with read-only tools
 * and plan-change proposals. Order for a message: safety screen (always, even with AI off) →
 * AI available → `ai_processing` consent → quota → model with tools.
 */
export class CoachService {
  private readonly background = new Set<Promise<unknown>>();

  constructor(private readonly deps: CoachServiceDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Waits for background work (memory extraction). For tests and graceful shutdown. */
  async settle(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
  }

  private runInBackground(work: Promise<unknown>) {
    const tracked = work.finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  // ----- Conversations ---------------------------------------------------------------------------

  async listConversations(userId: string, opts: { limit: number; cursor?: string | undefined }) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (opts.cursor) {
      const { at, id } = decodeCursor(opts.cursor);
      filter.$or = [{ lastMessageAt: { $lt: at } }, { lastMessageAt: at, _id: { $lt: id } }];
    }
    const docs = await this.deps.conversations
      .find(filter)
      .sort({ lastMessageAt: -1, _id: -1 })
      .limit(opts.limit + 1)
      .lean<CoachConversationDoc[]>();
    const page = docs.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      items: page.map(conversationView),
      nextCursor:
        docs.length > opts.limit && last ? encodeCursor(last.lastMessageAt, last._id) : null,
    };
  }

  async createConversation(userId: string, input: { title?: string | undefined }) {
    const now = this.now();
    const doc = await this.deps.conversations.create({
      userId: new Types.ObjectId(userId),
      title: input.title?.trim() ? titleFrom(input.title) : null,
      messageCount: 0,
      lastMessageAt: now,
    });
    return conversationView(doc.toObject<CoachConversationDoc>());
  }

  private async conversation(userId: string, id: string): Promise<CoachConversationDoc> {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Conversation not found.');
    const doc = await this.deps.conversations
      .findOne({ _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) })
      .lean<CoachConversationDoc>();
    if (!doc) throw errors.notFound('Conversation not found.');
    return doc;
  }

  /** Newest first; `nextCursor` pages back in time. */
  async listMessages(
    userId: string,
    conversationId: string,
    opts: { limit: number; cursor?: string | undefined },
  ) {
    const conv = await this.conversation(userId, conversationId);
    const filter: Record<string, unknown> = { conversationId: conv._id, userId: conv.userId };
    if (opts.cursor) {
      const { at, id } = decodeCursor(opts.cursor);
      filter.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: id } }];
    }
    const docs = await this.deps.messages
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(opts.limit + 1)
      .lean<CoachMessageDoc[]>();
    const page = docs.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      items: page.map(messageView),
      nextCursor: docs.length > opts.limit && last ? encodeCursor(last.createdAt, last._id) : null,
    };
  }

  /** Deletes the conversation, its messages and its proposals. Memories stay (separate consent). */
  async deleteConversation(userId: string, conversationId: string): Promise<void> {
    const conv = await this.conversation(userId, conversationId);
    await this.deps.messages.deleteMany({ conversationId: conv._id, userId: conv.userId });
    await this.deps.proposals.deleteForConversation(userId, conv._id);
    await this.deps.conversations.deleteOne({ _id: conv._id, userId: conv.userId });
  }

  /** Account deletion: every conversation, message, proposal and memory. */
  async deleteForUser(userId: string): Promise<void> {
    const uid = new Types.ObjectId(userId);
    await this.deps.messages.deleteMany({ userId: uid });
    await this.deps.conversations.deleteMany({ userId: uid });
    await this.deps.proposals.deleteForUser(userId);
    await this.deps.memories.deleteForUser(userId);
  }

  // ----- Sending a message -----------------------------------------------------------------------

  /**
   * Checks a message and returns the turn to stream. Throws (before anything is streamed) for
   * 404, 409/422 idempotency conflicts, 503 AI_UNAVAILABLE, 403 CONSENT_REQUIRED and 429.
   */
  async startTurn(
    userId: string,
    conversationId: string,
    input: SendInput,
    idempotencyKey: string,
    locale: Locale,
  ): Promise<CoachTurn> {
    const conv = await this.conversation(userId, conversationId);
    const existing = await this.deps.messages
      .findOne({
        conversationId: conv._id,
        role: 'user',
        $or: [{ clientMessageId: input.clientMessageId }, { idempotencyKey }],
      })
      .lean<CoachMessageDoc>();
    if (existing) {
      if (
        existing.clientMessageId !== input.clientMessageId ||
        existing.content !== input.content
      ) {
        throw new AppError(422, ErrorCode.IDEMPOTENCY_KEY_REUSED, {
          detail: 'This message id or Idempotency-Key was already used for a different message.',
        });
      }
      if (existing.status === 'complete' && existing.replyId) {
        return this.replayTurn(existing);
      }
      if (
        existing.status === 'pending' &&
        this.now().getTime() - existing.createdAt.getTime() < PENDING_STALE_MS
      ) {
        throw new AppError(409, ErrorCode.IDEMPOTENCY_IN_PROGRESS, {
          detail: 'The coach is still answering this message; retry shortly.',
          headers: { 'Retry-After': '2' },
        });
      }
    }

    // 1. Safety first: a crisis message is answered even when AI is off or not consented.
    const screen = screenMessage(input.content);
    if (screen.action !== 'allow') {
      return this.safetyTurn(conv, input, idempotencyKey, screen, locale, existing);
    }

    // 2. AI must be on, 3. consented, 4. within the allowance. Nothing is stored otherwise.
    const reason = await this.deps.ai.unavailableReason();
    if (reason) throw this.unavailable(reason);
    if (!(await this.deps.consents.isGranted(userId, 'ai_processing'))) {
      throw new AppError(403, ErrorCode.CONSENT_REQUIRED, {
        detail: 'Turn on "AI processing" in privacy settings to chat with the coach.',
      });
    }
    await this.deps.quota.consume(userId, 'coach_chat');

    let userMessage: CoachMessageDoc;
    try {
      userMessage = await this.saveUserMessage(conv, input, idempotencyKey, 'pending', existing);
    } catch (err) {
      await this.deps.quota.refund(userId, 'coach_chat');
      throw err;
    }
    return { events: (signal) => this.liveTurn(conv, userMessage, locale, signal) };
  }

  private unavailable(reason: string) {
    const budget = reason === 'budget_exhausted';
    const resetAt = windowOf('day', this.now()).resetAt;
    return new AppError(503, ErrorCode.AI_UNAVAILABLE, {
      detail: budget
        ? `The coach is resting until ${resetAt.toISOString()}. Your plans and logs still work.`
        : 'The AI coach is not switched on for this server. Your plans and logs still work.',
      headers: budget
        ? {
            'Retry-After': String(
              Math.max(1, Math.ceil((resetAt.getTime() - this.now().getTime()) / 1000)),
            ),
          }
        : {},
    });
  }

  private async saveUserMessage(
    conv: CoachConversationDoc,
    input: SendInput,
    idempotencyKey: string,
    status: 'pending' | 'complete',
    existing: CoachMessageDoc | null,
    safety?: CoachMessageDoc['safety'],
  ): Promise<CoachMessageDoc> {
    if (existing) {
      // A retry of a message whose reply failed: answer it again.
      const updated = await this.deps.messages
        .findOneAndUpdate(
          { _id: existing._id, status: existing.status },
          {
            $set: { status, idempotencyKey, ...(safety ? { safety } : {}) },
            $unset: { replyId: 1 },
          },
          { returnDocument: 'after' },
        )
        .lean<CoachMessageDoc>();
      if (!updated) {
        throw new AppError(409, ErrorCode.IDEMPOTENCY_IN_PROGRESS, {
          detail: 'The coach is already answering this message; retry shortly.',
          headers: { 'Retry-After': '2' },
        });
      }
      return updated;
    }
    try {
      const doc = await this.deps.messages.create({
        userId: conv.userId,
        conversationId: conv._id,
        role: 'user',
        content: input.content,
        status,
        clientMessageId: input.clientMessageId,
        idempotencyKey,
        ...(safety ? { safety } : {}),
        createdAt: this.now(),
      });
      return doc.toObject<CoachMessageDoc>();
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new AppError(409, ErrorCode.IDEMPOTENCY_IN_PROGRESS, {
          detail: 'This message is already being answered; retry shortly.',
          headers: { 'Retry-After': '2' },
        });
      }
      throw err;
    }
  }

  private async saveReply(
    conv: CoachConversationDoc,
    userMessage: CoachMessageDoc,
    reply: Omit<
      CoachMessageDoc,
      'userId' | 'conversationId' | 'role' | 'status' | 'replyTo' | 'createdAt'
    >,
  ): Promise<{ user: CoachMessageDoc; reply: CoachMessageDoc }> {
    const now = this.now();
    const created = await this.deps.messages.create({
      ...reply,
      userId: conv.userId,
      conversationId: conv._id,
      role: 'assistant',
      status: 'complete',
      replyTo: userMessage._id,
      // Strictly after the user message, so the history sorts right.
      createdAt: new Date(Math.max(now.getTime(), userMessage.createdAt.getTime() + 1)),
    });
    const user = await this.deps.messages
      .findOneAndUpdate(
        { _id: userMessage._id },
        { $set: { status: 'complete', replyId: created._id } },
        { returnDocument: 'after' },
      )
      .lean<CoachMessageDoc>();
    await this.deps.conversations.updateOne(
      { _id: conv._id, title: null },
      { $set: { title: titleFrom(userMessage.content) } },
    );
    await this.deps.conversations.updateOne(
      { _id: conv._id },
      { $inc: { messageCount: 2 }, $set: { lastMessageAt: now } },
    );
    return { user: user ?? userMessage, reply: created.toObject<CoachMessageDoc>() };
  }

  private async quotaAfter(userId: string): Promise<QuotaView | null> {
    const { quotas } = await this.deps.quota.status(userId);
    const chat = quotas.filter((q) => q.feature === 'coach_chat');
    return chat.reduce<QuotaView | null>((a, b) => (!a || b.remaining < a.remaining ? b : a), null);
  }

  // ----- Turn kinds ------------------------------------------------------------------------------

  private replayTurn(userMessage: CoachMessageDoc): CoachTurn {
    return { events: () => this.replayEvents(userMessage) };
  }

  private async *replayEvents(userMessage: CoachMessageDoc): AsyncGenerator<CoachEvent> {
    const reply = await this.deps.messages
      .findOne({ _id: userMessage.replyId, conversationId: userMessage.conversationId })
      .lean<CoachMessageDoc>();
    if (!reply) {
      yield {
        event: 'error',
        data: {
          code: 'AI_UNAVAILABLE',
          reason: 'missing',
          detail: 'Reply not found.',
          retryable: false,
        },
      };
      return;
    }
    const proposals = reply.proposalIds?.length
      ? (
          await this.deps.proposalModel
            .find({ _id: { $in: reply.proposalIds }, userId: userMessage.userId })
            .lean()
        ).map(proposalView)
      : [];
    yield { event: 'delta', data: { text: reply.content } };
    for (const p of proposals) yield { event: 'proposal', data: p };
    yield {
      event: 'done',
      data: {
        userMessage: messageView(userMessage),
        message: messageView(reply),
        proposals,
        safety: reply.safety
          ? {
              action: reply.safety.action,
              category: reply.safety.category,
              response: screenMessage(userMessage.content).response ?? {
                en: reply.content,
                hi: reply.content,
              },
            }
          : null,
        usage: reply.usage
          ? {
              calls: reply.usage.calls,
              inputTokens: reply.usage.inputTokens,
              outputTokens: reply.usage.outputTokens,
            }
          : null,
        quota: await this.quotaAfter(userMessage.userId.toHexString()),
        replayed: true,
      },
    };
  }

  private async safetyTurn(
    conv: CoachConversationDoc,
    input: SendInput,
    idempotencyKey: string,
    screen: ScreenResult,
    locale: Locale,
    existing: CoachMessageDoc | null,
  ): Promise<CoachTurn> {
    const { response, category, ruleId } = screen;
    if (screen.action === 'allow' || !response || !category || !ruleId) {
      throw new Error('safetyTurn needs a screen result that escalates or refuses');
    }
    const safety = { action: screen.action, category, ruleId };
    // Logged by category and rule only, never the text (docs/plan/06 §1.4).
    this.deps.logger.info(
      {
        event: 'coach_safety',
        category: safety.category,
        action: safety.action,
        ruleId: safety.ruleId,
      },
      'coach safety screen answered',
    );
    const userMessage = await this.saveUserMessage(
      conv,
      input,
      idempotencyKey,
      'pending',
      existing,
      safety,
    );
    const saved = await this.saveReply(conv, userMessage, {
      _id: new Types.ObjectId(),
      content: response[locale],
      safety,
    });
    const quota = await this.quotaAfter(conv.userId.toHexString()).catch(() => null);
    return {
      // eslint-disable-next-line @typescript-eslint/require-await
      async *events() {
        yield { event: 'delta', data: { text: saved.reply.content } };
        yield {
          event: 'done',
          data: {
            userMessage: messageView(saved.user),
            message: messageView(saved.reply),
            proposals: [],
            safety: { action: safety.action, category: safety.category, response },
            usage: null,
            quota,
            replayed: false,
          },
        };
      },
    };
  }

  /** Earlier exchanges for the model: complete, model-answered pairs within the budget. */
  private async history(
    conv: CoachConversationDoc,
    before: CoachMessageDoc,
  ): Promise<ChatMessage[]> {
    const users = await this.deps.messages
      .find({
        conversationId: conv._id,
        role: 'user',
        status: 'complete',
        safety: { $exists: false },
        replyId: { $exists: true },
        _id: { $ne: before._id },
        createdAt: { $lte: before.createdAt },
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(HISTORY_MAX_EXCHANGES)
      .lean<CoachMessageDoc[]>();
    const replies = await this.deps.messages
      .find({
        _id: { $in: users.flatMap((u) => (u.replyId ? [u.replyId] : [])) },
        conversationId: conv._id,
      })
      .lean<CoachMessageDoc[]>();
    const byId = new Map(replies.map((r) => [r._id.toHexString(), r]));
    const out: ChatMessage[] = [];
    let chars = 0;
    for (const u of users) {
      const r = u.replyId ? byId.get(u.replyId.toHexString()) : undefined;
      // Declined or unfinished exchanges are left out of later context.
      if (!r || r.note === 'refused') continue;
      chars += u.content.length + r.content.length;
      if (chars > HISTORY_MAX_CHARS) break;
      out.unshift(
        { role: 'user', content: [{ type: 'text', text: u.content }] },
        { role: 'assistant', content: [{ type: 'text', text: r.content }] },
      );
    }
    return out;
  }

  private async *liveTurn(
    conv: CoachConversationDoc,
    userMessage: CoachMessageDoc,
    locale: Locale,
    signal?: AbortSignal,
  ): AsyncGenerator<CoachEvent> {
    const userId = conv.userId.toHexString();
    const replyId = new Types.ObjectId();
    const runner = new CoachToolRunner(
      { ...this.deps.tools, proposals: this.deps.proposals },
      { userId, locale, conversationId: conv._id.toHexString(), messageId: replyId.toHexString() },
    );
    const usage = {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      costMicroUsd: 0,
    };
    const proposals: ProposalView[] = [];
    const toolsUsed: string[] = [];
    let text = '';
    let model = this.deps.aiModel;
    let note: string | undefined;

    const fail = async (err: unknown): Promise<CoachEvent> => {
      const failure =
        err instanceof AiCallError ? err : new AiCallError('provider_error', { cause: err });
      if (!(err instanceof AiCallError))
        this.deps.logger.error({ err, userId }, 'coach turn failed');
      await this.deps.messages.updateOne({ _id: userMessage._id }, { $set: { status: 'failed' } });
      // No answer was produced: the message doesn't count against the allowance.
      if (usage.calls === 0 || usage.outputTokens === 0) {
        await this.deps.quota.refund(userId, 'coach_chat');
      }
      return {
        event: 'error',
        data: {
          code: 'AI_UNAVAILABLE',
          reason: failure.reason,
          detail:
            failure.reason === 'budget_exhausted'
              ? 'The coach is resting for today. Your plans and logs still work.'
              : 'The coach could not answer just now. Please try again.',
          retryable: failure.reason !== 'not_configured',
        },
      };
    };

    try {
      const [memories, history] = await Promise.all([
        this.deps.memories.forContext(userId),
        this.history(conv, userMessage),
      ]);
      const context = await buildCoachContext(this.deps.context, userId, locale, memories);
      const messages: ChatMessage[] = [
        ...history,
        { role: 'user', content: [{ type: 'text', text: userMessage.content }] },
      ];

      for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
        let roundStarted = false;
        const calls: { id: string; name: string; input: unknown }[] = [];
        let final: { stopReason: string; content: ChatPart[] } | null = null;
        for await (const ev of this.deps.ai.chat(
          {
            feature: 'coach_chat',
            model: this.deps.aiModel,
            system: COACH_SYSTEM[locale],
            context,
            messages,
            tools: COACH_TOOLS,
            maxTokens: REPLY_MAX_TOKENS,
            effort: 'low',
            userId,
          },
          {
            promptVersion: COACH_PROMPT_VERSION,
            attempt: `round-${String(round)}`,
            refId: replyId.toHexString(),
          },
          signal,
        )) {
          if (ev.type === 'text') {
            if (!ev.text) continue;
            if (!roundStarted && text.trim()) {
              text += '\n\n';
              yield { event: 'delta', data: { text: '\n\n' } };
            }
            roundStarted = true;
            text += ev.text;
            yield { event: 'delta', data: { text: ev.text } };
          } else if (ev.type === 'tool_use') {
            calls.push(ev);
          } else {
            final = { stopReason: ev.stopReason, content: ev.content };
            model = ev.model;
            usage.calls += 1;
            usage.inputTokens += ev.usage.inputTokens;
            usage.outputTokens += ev.usage.outputTokens;
            usage.cacheReadInputTokens += ev.usage.cacheReadInputTokens;
            usage.costMicroUsd += costMicroUsd(ev.model, ev.usage);
          }
        }
        if (!final) throw new AiCallError('provider_error', { message: 'stream ended early' });

        if (final.stopReason === 'refusal') {
          note = 'refused';
          text = COACH_FALLBACKS.refused[locale];
          break;
        }
        if (final.stopReason === 'tool_use' && calls.length) {
          if (round === MAX_TOOL_ROUNDS) {
            note = 'tool_limit';
            break;
          }
          // The whole assistant turn goes back unchanged, then one message with every result.
          messages.push({ role: 'assistant', content: final.content });
          const results: ChatPart[] = [];
          for (const call of calls) {
            const outcome = await runner.run(call.name, call.input);
            results.push({
              type: 'tool_result',
              toolUseId: call.id,
              content: outcome.content,
              ...(outcome.isError ? { isError: true } : {}),
            });
            toolsUsed.push(call.name);
            yield { event: 'tool', data: { id: call.id, name: call.name, ok: !outcome.isError } };
            if (outcome.proposal) {
              proposals.push(outcome.proposal);
              yield { event: 'proposal', data: outcome.proposal };
            }
          }
          messages.push({ role: 'user', content: results });
          continue;
        }
        if (final.stopReason === 'max_tokens') note = 'max_tokens';
        break;
      }
    } catch (err) {
      if (signal?.aborted) {
        await this.deps.messages.updateOne(
          { _id: userMessage._id },
          { $set: { status: 'failed' } },
        );
        return;
      }
      if (!text.trim() && !proposals.length) {
        yield await fail(err);
        return;
      }
      note = 'interrupted';
    }

    if (!text.trim()) {
      note ??= 'empty';
      text = COACH_FALLBACKS.incomplete[locale];
      yield { event: 'delta', data: { text } };
    } else if (note === 'tool_limit' || note === 'interrupted') {
      const tail = `\n\n${COACH_FALLBACKS.incomplete[locale]}`;
      text += tail;
      yield { event: 'delta', data: { text: tail } };
    }

    const saved = await this.saveReply(conv, userMessage, {
      _id: replyId,
      content: text.slice(0, 20_000),
      model,
      promptVersion: COACH_PROMPT_VERSION,
      usage,
      tools: toolsUsed,
      proposalIds: proposals.map((p) => new Types.ObjectId(p.id)),
      ...(note ? { note } : {}),
    });
    yield {
      event: 'done',
      data: {
        userMessage: messageView(saved.user),
        message: messageView(saved.reply),
        proposals,
        safety: null,
        usage: {
          calls: usage.calls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        },
        quota: await this.quotaAfter(userId),
        replayed: false,
      },
    };

    if (!note) {
      this.runInBackground(
        this.deps.memories.extract(userId, {
          messageId: userMessage._id.toHexString(),
          conversationId: conv._id.toHexString(),
          text: userMessage.content,
        }),
      );
    }
  }
}
