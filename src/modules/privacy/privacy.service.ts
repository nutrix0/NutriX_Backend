import { randomBytes } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import { hmacHex } from '../../core/crypto/keys.js';
import { AppError, ErrorCode } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import type { AuthService, TransactionRunner } from '../auth/auth.service.js';
import type { SessionService } from '../auth/session.service.js';
import type { EmailOutbox } from '../email/email.outbox.js';
import type { UserModel } from '../users/user.model.js';
import type { UserWithId } from '../users/user.view.js';
import type { DataExporter } from './data-export.js';
import type {
  AccountDeletionDoc,
  DeletionChannel,
  DeletionLinkDoc,
  DeletionRecordDoc,
  PrivacyAction,
  PrivacyAuditDoc,
} from './privacy.models.js';

export const ERASURE_JOB_NAME = 'erase-due-accounts';
export const ERASURE_SCHEDULER_ID = 'privacy-erasure-daily';

/** Days between a deletion request and erasure; the user can cancel until then. */
export const DELETION_GRACE_DAYS = 30;
/** Data exports allowed per user per rolling 24 hours. */
export const EXPORTS_PER_DAY = 5;
/** Deletion links emailed per account per rolling 24 hours (more requests are dropped silently). */
export const DELETION_LINKS_PER_DAY = 3;
export const DELETION_LINK_TTL_HOURS = 24;

const DAY_MS = 86_400_000;

/** One part of erasing an account. `collections` lists what it empties, for the parity test. */
export interface ErasureStep {
  name: string;
  collections: readonly string[];
  run: (userId: string) => Promise<void>;
}

export interface PrivacyContext {
  channel?: 'android' | 'ios' | 'web' | 'unknown' | undefined;
  ipHash?: string | undefined;
}

export type DeletionStatus =
  { status: 'none' } | { status: 'scheduled'; requestedAt: string; scheduledFor: string };

export interface PrivacyServiceDeps {
  users: UserModel;
  deletions: Model<AccountDeletionDoc>;
  links: Model<DeletionLinkDoc>;
  records: Model<DeletionRecordDoc>;
  audit: Model<PrivacyAuditDoc>;
  auth: AuthService;
  sessions: SessionService;
  outbox: EmailOutbox;
  transaction: TransactionRunner;
  exporter: DataExporter;
  /** Every module's erasure, in order; the user document and the job's own records come last. */
  erasure: readonly ErasureStep[];
  /** Pepper for subject/email hashes in deletion records and the audit trail. */
  pepper: Buffer;
  /** Keyed hash for deletion-link tokens. */
  linkKey: Buffer;
  webBaseUrl: string;
  /** Runs after a deletion is scheduled (billing stops future renewals). Failures are logged. */
  onDeletionScheduled?: (userId: string) => Promise<void>;
  logger: Logger;
  now?: () => Date;
}

const scheduledView = (d: AccountDeletionDoc): DeletionStatus => ({
  status: 'scheduled',
  requestedAt: d.requestedAt.toISOString(),
  scheduledFor: d.scheduledFor.toISOString(),
});

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

/**
 * DPDP data rights: export (access), and erasure with a 30-day grace period. Erasure is a
 * daily job that is idempotent and resumable: each step deletes by user id, so re-running a
 * half-finished erasure simply finishes it.
 */
export class PrivacyService {
  constructor(private readonly deps: PrivacyServiceDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Collections the erasure empties (the user document itself is deleted separately). */
  get erasureCollections(): string[] {
    return [...this.deps.erasure.flatMap((s) => s.collections), 'users', 'account_deletions'];
  }

  get exportCollections(): string[] {
    return this.deps.exporter.collections;
  }

  /** Pseudonymous, irreversible id for the audit trail and deletion records. */
  subjectHash(userId: string): string {
    return hmacHex(this.deps.pepper, `subject:${userId}`);
  }

  private emailHash(email: string): string {
    return hmacHex(this.deps.pepper, `email:${email.trim().toLowerCase()}`);
  }

  private async recordAudit(userId: string, action: PrivacyAction, ctx: PrivacyContext = {}) {
    await this.deps.audit.create({
      subjectHash: this.subjectHash(userId),
      action,
      at: this.now(),
      channel: ctx.channel ?? 'unknown',
      ...(ctx.ipHash ? { ipHash: ctx.ipHash } : {}),
    });
  }

  private async loadUser(userId: string): Promise<UserWithId> {
    const user = await this.deps.users.findById(userId).lean<UserWithId>();
    if (!user) throw new AppError(401, ErrorCode.INVALID_TOKEN, { detail: 'Account not found.' });
    return user;
  }

  private findDeletion(userId: string) {
    return this.deps.deletions
      .findOne({ userId: new Types.ObjectId(userId) })
      .lean<AccountDeletionDoc>();
  }

  /** For the account views (me, sign-in, refresh). */
  async scheduledFor(userId: string): Promise<Date | null> {
    return (await this.findDeletion(userId))?.scheduledFor ?? null;
  }

  // ----- Export ------------------------------------------------------------------------------

  /**
   * Checks the daily limit and records the export, then returns a writer for the route.
   * Throws (before anything is written) when the limit is reached.
   */
  async beginExport(userId: string, ctx: PrivacyContext = {}) {
    const user = await this.loadUser(userId);
    const now = this.now();
    const since = new Date(now.getTime() - DAY_MS);
    const recent = await this.deps.audit
      .find({ subjectHash: this.subjectHash(userId), action: 'export', at: { $gt: since } })
      .sort({ at: 1 })
      .lean<PrivacyAuditDoc[]>();
    if (recent.length >= EXPORTS_PER_DAY) {
      const oldest = recent[0]?.at ?? now;
      const retryAfter = Math.max(1, Math.ceil((oldest.getTime() + DAY_MS - now.getTime()) / 1000));
      throw new AppError(429, ErrorCode.RATE_LIMITED, {
        detail: `You can download your data ${EXPORTS_PER_DAY} times a day. Try again later.`,
        headers: { 'Retry-After': String(retryAfter) },
      });
    }
    await this.recordAudit(userId, 'export', ctx);
    const deletion = await this.findDeletion(userId);
    const subject = {
      user,
      locale: user.locale,
      deletion: deletion
        ? { requestedAt: deletion.requestedAt, scheduledFor: deletion.scheduledFor }
        : null,
      generatedAt: now,
    };
    return {
      filename: `nutrix-export-${now.toISOString().slice(0, 10)}.json`,
      write: (sink: (chunk: string) => Promise<void>) => this.deps.exporter.write(subject, sink),
    };
  }

  // ----- Deletion ----------------------------------------------------------------------------

  async deletionStatus(userId: string): Promise<DeletionStatus> {
    const doc = await this.findDeletion(userId);
    return doc ? scheduledView(doc) : { status: 'none' };
  }

  async sendDeletionCode(userId: string): Promise<{ expiresAt: string }> {
    const { expiresAt } = await this.deps.auth.sendDeleteAccountCode(userId);
    return { expiresAt: expiresAt.toISOString() };
  }

  /** Signed-in request: re-authenticate, then schedule. */
  async requestDeletion(
    userId: string,
    proof: { password?: string | undefined; code?: string | undefined },
    ctx: PrivacyContext = {},
  ): Promise<DeletionStatus> {
    const user = await this.deps.auth.reauthenticate(userId, proof);
    return this.schedule(user, 'app', ctx);
  }

  /**
   * Staff (admin dashboard) schedule deletion for a user who asked through support. Same grace
   * period, email and cancel link as a self-service request; the caller audits who did it.
   */
  async scheduleOnBehalf(userId: string, ctx: PrivacyContext = {}): Promise<DeletionStatus> {
    return this.schedule(await this.loadUser(userId), 'staff', ctx);
  }

  /**
   * Schedules erasure in DELETION_GRACE_DAYS, signs out every device and emails the date.
   * Asking again while scheduled returns the existing date (nothing is re-sent).
   */
  private async schedule(
    user: UserWithId,
    via: DeletionChannel,
    ctx: PrivacyContext,
  ): Promise<DeletionStatus> {
    const userId = user._id.toHexString();
    const existing = await this.findDeletion(userId);
    if (existing) return scheduledView(existing);

    const now = this.now();
    const scheduledFor = new Date(now.getTime() + DELETION_GRACE_DAYS * DAY_MS);
    let doc: AccountDeletionDoc;
    try {
      doc = await this.deps.transaction(async (session) => {
        const [created] = await this.deps.deletions.create(
          [{ userId: user._id, requestedAt: now, scheduledFor, via, startedAt: null }],
          { session },
        );
        // A suspended account stays suspended; it's erased all the same.
        await this.deps.users.updateOne(
          { _id: user._id, status: 'active' },
          { $set: { status: 'pending_deletion' } },
          { session },
        );
        if (!created) throw new Error('account deletion insert returned nothing');
        return created.toObject();
      });
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      const raced = await this.findDeletion(userId);
      if (!raced) throw err;
      return scheduledView(raced);
    }

    await this.deps.sessions.revokeAllForUser(userId, 'account_deletion');
    await this.deps.onDeletionScheduled?.(userId).catch((err: unknown) => {
      this.deps.logger.error({ err, userId }, 'could not stop renewals for a deleted account');
    });
    await this.recordAudit(userId, 'deletion_requested', ctx);
    await this.deps.outbox
      .enqueue({
        template: 'deletion_scheduled',
        to: user.email,
        locale: user.locale,
        data: {
          scheduledFor: scheduledFor.toISOString(),
          manageUrl: `${this.deps.webBaseUrl}/account/privacy`,
        },
      })
      .catch((err: unknown) => {
        this.deps.logger.error({ err, userId }, 'could not queue deletion-scheduled email');
      });
    this.deps.logger.info({ userId, scheduledFor, via }, 'account deletion scheduled');
    return scheduledView(doc);
  }

  /** Cancels a scheduled deletion (any time before the erasure job has started on it). */
  async cancelDeletion(userId: string, ctx: PrivacyContext = {}): Promise<DeletionStatus> {
    const uid = new Types.ObjectId(userId);
    const cancelled = await this.deps.transaction(async (session) => {
      const removed = await this.deps.deletions
        .findOneAndDelete({ userId: uid, startedAt: null }, { session })
        .lean<AccountDeletionDoc>();
      if (!removed) return false;
      await this.deps.users.updateOne(
        { _id: uid, status: 'pending_deletion' },
        { $set: { status: 'active' } },
        { session },
      );
      return true;
    });
    if (!cancelled) {
      if (await this.findDeletion(userId)) {
        throw new AppError(409, ErrorCode.CONFLICT, {
          detail: 'This account is already being deleted and can no longer be restored.',
        });
      }
      return { status: 'none' };
    }
    const user = await this.loadUser(userId);
    await this.recordAudit(userId, 'deletion_cancelled', ctx);
    await this.deps.outbox
      .enqueue({
        template: 'deletion_cancelled',
        to: user.email,
        locale: user.locale,
        data: { at: this.now().toISOString() },
      })
      .catch((err: unknown) => {
        this.deps.logger.error({ err, userId }, 'could not queue deletion-cancelled email');
      });
    return { status: 'none' };
  }

  // ----- Public deletion request (no app needed) ------------------------------------------

  private linkHash(token: string) {
    return hmacHex(this.deps.linkKey, `deletion-link:${token}`);
  }

  /**
   * Emails a single-use confirmation link if an account uses this address. Callers always
   * answer 202, whatever happens here, so the response never reveals whether it exists.
   */
  async requestDeletionLink(email: string, ctx: PrivacyContext = {}): Promise<void> {
    const user = await this.deps.users.findOne({ email }).lean<UserWithId>();
    if (!user) return;
    const now = this.now();
    const recent = await this.deps.links.countDocuments({
      userId: user._id,
      createdAt: { $gt: new Date(now.getTime() - DAY_MS) },
    });
    if (recent >= DELETION_LINKS_PER_DAY) return;

    const token = randomBytes(32).toString('base64url');
    await this.deps.links.create({
      userId: user._id,
      tokenHash: this.linkHash(token),
      expiresAt: new Date(now.getTime() + DELETION_LINK_TTL_HOURS * 3_600_000),
      consumedAt: null,
      createdAt: now,
    });
    await this.recordAudit(user._id.toHexString(), 'deletion_link_requested', ctx);
    await this.deps.outbox.enqueue({
      template: 'deletion_link',
      to: user.email,
      locale: user.locale,
      data: {
        url: `${this.deps.webBaseUrl}/delete-account/confirm?token=${token}`,
        ttlHours: DELETION_LINK_TTL_HOURS,
      },
    });
  }

  /** Consumes a link from requestDeletionLink and schedules the deletion like the app does. */
  async confirmDeletionLink(token: string, ctx: PrivacyContext = {}): Promise<DeletionStatus> {
    const now = this.now();
    const link = await this.deps.links
      .findOneAndUpdate(
        { tokenHash: this.linkHash(token), consumedAt: null, expiresAt: { $gt: now } },
        { $set: { consumedAt: now } },
        { returnDocument: 'after' },
      )
      .lean<DeletionLinkDoc>();
    const user = link ? await this.deps.users.findById(link.userId).lean<UserWithId>() : null;
    if (!link || !user) {
      throw new AppError(400, ErrorCode.INVALID_LINK, {
        detail: 'This link has expired or was already used. Request a new one.',
      });
    }
    await this.recordAudit(user._id.toHexString(), 'deletion_link_confirmed', ctx);
    return this.schedule(user, 'web_link', ctx);
  }

  // ----- Erasure ----------------------------------------------------------------------------

  /**
   * Erases every account whose grace period is over (the daily job; also callable by hand).
   * One failure doesn't stop the others; a failed account is retried on the next run.
   */
  async runErasure(limit = 100): Promise<{ erased: number; failed: number }> {
    const due = await this.deps.deletions
      .find({ scheduledFor: { $lte: this.now() } })
      .sort({ scheduledFor: 1 })
      .limit(limit)
      .lean<AccountDeletionDoc[]>();
    let erased = 0;
    let failed = 0;
    for (const doc of due) {
      try {
        await this.erase(doc);
        erased++;
      } catch (err) {
        failed++;
        this.deps.logger.error({ err, deletionId: doc._id.toHexString() }, 'erasure failed');
      }
    }
    return { erased, failed };
  }

  private async erase(doc: AccountDeletionDoc): Promise<void> {
    const userId = doc.userId.toHexString();
    const now = this.now();
    await this.deps.deletions.updateOne(
      { _id: doc._id, startedAt: null },
      { $set: { startedAt: now } },
    );
    const user = await this.deps.users.findById(userId).lean<UserWithId>();
    const subjectHash = this.subjectHash(userId);

    // Proof of erasure first, while the email is still known (a resumed run may find it gone).
    await this.deps.records.updateOne(
      { subjectHash },
      {
        $setOnInsert: {
          subjectHash,
          emailHash: user ? this.emailHash(user.email) : 'unavailable',
          requestedAt: doc.requestedAt,
          scheduledFor: doc.scheduledFor,
          via: doc.via,
          startedAt: doc.startedAt ?? now,
          erasedAt: null,
        },
      },
      { upsert: true },
    );

    if (user) await this.deps.sessions.revokeAllForUser(userId, 'account_deletion');
    for (const step of this.deps.erasure) await step.run(userId);

    if (user) {
      await this.deps.outbox
        .enqueue({
          template: 'account_erased',
          to: user.email,
          locale: user.locale,
          data: { at: now.toISOString() },
        })
        .catch((err: unknown) => {
          this.deps.logger.error({ err }, 'could not queue account-erased email');
        });
      await this.deps.users.deleteOne({ _id: doc.userId });
    }
    // A second pass catches anything written while the first ran (e.g. a sign-in mid-erasure).
    for (const step of this.deps.erasure) await step.run(userId);

    await this.deps.records.updateOne({ subjectHash }, { $set: { erasedAt: this.now() } });
    await this.recordAudit(userId, 'erased');
    await this.deps.deletions.deleteOne({ _id: doc._id });
    this.deps.logger.info({ subjectHash }, 'account erased');
  }
}
