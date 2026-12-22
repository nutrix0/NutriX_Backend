import { Types, type ClientSession } from 'mongoose';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import { LEGAL_VERSIONS } from '../legal/legal-documents.js';
import {
  CONSENT_PURPOSES,
  type ConsentDoc,
  type ConsentModel,
  type ConsentPurpose,
} from './consent.model.js';

/** Which document's version a purpose's consent refers to. */
export function noticeFor(purpose: ConsentPurpose): 'terms' | 'privacy-notice' {
  return purpose === 'terms' ? 'terms' : 'privacy-notice';
}

export function currentNoticeVersion(purpose: ConsentPurpose): string {
  return LEGAL_VERSIONS[noticeFor(purpose)];
}

/** Accepting terms and the privacy notice is what an account is; withdrawing means deleting it. */
export const REQUIRED_PURPOSES: readonly ConsentPurpose[] = ['terms', 'privacy_notice'];

export interface ConsentState {
  purpose: ConsentPurpose;
  granted: boolean;
  noticeVersion: string | null;
  currentNoticeVersion: string;
  /** True when granted against an older notice version: the client should re-ask. */
  needsReconsent: boolean;
  updatedAt: Date | null;
  required: boolean;
}

export interface ConsentContext {
  locale: Locale;
  channel: 'android' | 'ios' | 'web' | 'unknown';
  ipHash?: string | undefined;
}

/** Called when a consent is withdrawn so the owning module can stop processing (e.g. delete data). */
export type WithdrawalHandler = (userId: string) => Promise<void>;

export class ConsentService {
  private readonly withdrawalHandlers = new Map<ConsentPurpose, WithdrawalHandler[]>();

  constructor(private readonly model: ConsentModel) {}

  onWithdraw(purpose: ConsentPurpose, handler: WithdrawalHandler) {
    this.withdrawalHandlers.set(purpose, [
      ...(this.withdrawalHandlers.get(purpose) ?? []),
      handler,
    ]);
  }

  async record(
    userId: string,
    purpose: ConsentPurpose,
    granted: boolean,
    noticeVersion: string,
    ctx: ConsentContext,
    session?: ClientSession,
  ) {
    if (noticeVersion !== currentNoticeVersion(purpose)) {
      throw new AppError(409, ErrorCode.NOTICE_VERSION_MISMATCH, {
        detail: `Show the current ${noticeFor(purpose)} (version ${currentNoticeVersion(purpose)}) and send that version.`,
      });
    }
    await this.model.create(
      [
        {
          userId: new Types.ObjectId(userId),
          purpose,
          granted,
          noticeVersion,
          locale: ctx.locale,
          channel: ctx.channel,
          ipHash: ctx.ipHash,
        },
      ],
      session ? { session } : {},
    );
  }

  /** Grants or withdraws one purpose, running withdrawal handlers when consent is removed. */
  async update(
    userId: string,
    purpose: ConsentPurpose,
    granted: boolean,
    noticeVersion: string,
    ctx: ConsentContext,
  ): Promise<ConsentState> {
    if (!granted && REQUIRED_PURPOSES.includes(purpose)) {
      throw new AppError(409, ErrorCode.CONSENT_NOT_WITHDRAWABLE, {
        detail:
          'Accepting the terms and privacy notice is required for an account. Delete your account instead.',
      });
    }
    await this.record(userId, purpose, granted, noticeVersion, ctx);
    if (!granted) {
      for (const handler of this.withdrawalHandlers.get(purpose) ?? []) await handler(userId);
    }
    const state = (await this.current(userId)).find((s) => s.purpose === purpose);
    if (!state) throw new Error(`unknown consent purpose ${purpose}`);
    return state;
  }

  async isGranted(userId: string, purpose: ConsentPurpose): Promise<boolean> {
    const latest = await this.model
      .findOne({ userId: new Types.ObjectId(userId), purpose })
      .sort({ createdAt: -1, _id: -1 })
      .lean<ConsentDoc>();
    return latest?.granted === true;
  }

  async current(userId: string): Promise<ConsentState[]> {
    const latest = await this.model.aggregate<ConsentDoc>([
      { $match: { userId: new Types.ObjectId(userId) } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $group: { _id: '$purpose', doc: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$doc' } },
    ]);
    const byPurpose = new Map(latest.map((d) => [d.purpose, d]));
    return CONSENT_PURPOSES.map((purpose) => {
      const doc = byPurpose.get(purpose);
      const version = currentNoticeVersion(purpose);
      return {
        purpose,
        granted: doc?.granted ?? false,
        noticeVersion: doc?.noticeVersion ?? null,
        currentNoticeVersion: version,
        needsReconsent: doc?.granted === true && doc.noticeVersion !== version,
        updatedAt: doc?.createdAt ?? null,
        required: REQUIRED_PURPOSES.includes(purpose),
      };
    });
  }
}
