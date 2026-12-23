import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import type { AiService } from '../../ai/ai.service.js';
import {
  COACH_MEMORY_PROMPT_VERSION,
  COACH_MEMORY_SYSTEM,
  MEMORY_BLOCKLIST,
  MemoryExtractionSchema,
} from '../../ai/prompts/coach-chat.v1.js';
import { AiCallError } from '../../ai/types.js';
import { errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import { screenMessage } from '../../engine/ai/safety-screen.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { CoachMemoryDoc, CoachMemoryModel } from './coach.models.js';

/** Facts kept per user; extraction stops adding when full (the user can delete some). */
export const MAX_MEMORIES = 50;
/** Facts proposed by one extraction. */
export const MAX_FACTS_PER_MESSAGE = 3;
/** Memories sent to the model with each chat turn (newest first). */
export const MEMORIES_IN_CONTEXT = 20;

const normaliseFact = (fact: string) =>
  fact
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/[.!]+$/u, '')
    .trim();

export const memoryKey = (fact: string) =>
  createHash('sha256').update(normaliseFact(fact)).digest('hex').slice(0, 32);

/** Whether a proposed fact may be stored: short, not medical or sensitive, not a crisis. */
export function acceptableFact(fact: string): boolean {
  const trimmed = fact.trim();
  if (trimmed.length < 8 || trimmed.length > 200) return false;
  if (MEMORY_BLOCKLIST.test(trimmed)) return false;
  return screenMessage(trimmed).action === 'allow';
}

export const memoryView = (m: CoachMemoryDoc) => ({
  id: m._id.toHexString(),
  fact: m.fact,
  kind: m.kind,
  sourceMessageId: m.sourceMessageId.toHexString(),
  conversationId: m.conversationId.toHexString(),
  createdAt: m.createdAt,
});

/**
 * Long-term coach memories, only with the `ai_memory` consent. A small structured call picks
 * at most three durable, non-medical facts from a user message; the user can see and delete
 * every one, and withdrawing the consent deletes them all.
 */
export class CoachMemoryService {
  constructor(
    private readonly deps: {
      model: CoachMemoryModel;
      consents: ConsentService;
      ai: AiService;
      aiModel: string;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  enabled(userId: string): Promise<boolean> {
    return this.deps.consents.isGranted(userId, 'ai_memory');
  }

  async list(userId: string) {
    const [enabled, docs] = await Promise.all([
      this.enabled(userId),
      this.deps.model
        .find({ userId: new Types.ObjectId(userId) })
        .sort({ createdAt: -1, _id: -1 })
        .limit(MAX_MEMORIES)
        .lean<CoachMemoryDoc[]>(),
    ]);
    return { enabled, items: docs.map(memoryView) };
  }

  /** Facts for the chat context; none without consent. */
  async forContext(userId: string): Promise<string[]> {
    if (!(await this.enabled(userId))) return [];
    const docs = await this.deps.model
      .find({ userId: new Types.ObjectId(userId) }, { fact: 1 })
      .sort({ createdAt: -1, _id: -1 })
      .limit(MEMORIES_IN_CONTEXT)
      .lean<Pick<CoachMemoryDoc, 'fact'>[]>();
    return docs.map((d) => d.fact);
  }

  async remove(userId: string, id: string): Promise<void> {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Memory not found.');
    const res = await this.deps.model.deleteOne({
      _id: new Types.ObjectId(id),
      userId: new Types.ObjectId(userId),
    });
    if (!res.deletedCount) throw errors.notFound('Memory not found.');
  }

  async deleteForUser(userId: string): Promise<void> {
    await this.deps.model.deleteMany({ userId: new Types.ObjectId(userId) });
  }

  /**
   * Proposes and stores up to three facts from one user message. Returns how many were stored.
   * Never throws: memory is a nicety and must not affect the chat.
   */
  async extract(
    userId: string,
    source: { messageId: string; conversationId: string; text: string },
  ): Promise<number> {
    try {
      if (!(await this.enabled(userId))) return 0;
      if ((await this.deps.ai.unavailableReason()) !== null) return 0;
      const uid = new Types.ObjectId(userId);
      const count = await this.deps.model.countDocuments({ userId: uid });
      if (count >= MAX_MEMORIES) return 0;
      const known = await this.forContext(userId);
      const result = await this.deps.ai.generate(
        {
          feature: 'coach_chat',
          model: this.deps.aiModel,
          system: COACH_MEMORY_SYSTEM,
          messages: [
            {
              role: 'user',
              content: [
                {
                  text: [
                    '<known_facts>',
                    ...(known.length ? known.map((f) => `- ${f}`) : ['(none)']),
                    '</known_facts>',
                    'Do not repeat known facts.',
                  ].join('\n'),
                },
                { text: `<message>\n${source.text}\n</message>` },
              ],
            },
          ],
          schema: MemoryExtractionSchema,
          maxTokens: 600,
          effort: 'low',
          userId,
        },
        { promptVersion: COACH_MEMORY_PROMPT_VERSION, attempt: 'memory', refId: source.messageId },
      );
      // The consent may have been withdrawn while the model was answering.
      if (!(await this.enabled(userId))) return 0;
      const room = MAX_MEMORIES - count;
      const facts = result.data.memories
        .map((m) => ({ ...m, fact: m.fact.trim() }))
        .filter((m) => acceptableFact(m.fact))
        .slice(0, Math.min(MAX_FACTS_PER_MESSAGE, room));
      let stored = 0;
      for (const m of facts) {
        const res = await this.deps.model.updateOne(
          { userId: uid, key: memoryKey(m.fact) },
          {
            $setOnInsert: {
              userId: uid,
              fact: m.fact,
              kind: m.kind,
              key: memoryKey(m.fact),
              sourceMessageId: new Types.ObjectId(source.messageId),
              conversationId: new Types.ObjectId(source.conversationId),
              createdAt: this.now(),
            },
          },
          { upsert: true },
        );
        stored += res.upsertedCount;
      }
      return stored;
    } catch (err) {
      if (!(err instanceof AiCallError)) {
        this.deps.logger.warn({ err, userId }, 'coach memory extraction failed');
      }
      return 0;
    }
  }
}
