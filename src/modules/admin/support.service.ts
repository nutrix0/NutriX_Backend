import { Types, type Model } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import type { EmailOutbox } from '../email/email.outbox.js';
import type { NotificationService } from '../progress/notification.service.js';
import type { UserModel } from '../users/user.model.js';
import {
  TICKET_STATUSES,
  type FeedbackDoc,
  type SupportTicketDoc,
  type TicketCategory,
  type TicketStatus,
} from './admin.models.js';
import { decodeCursor, encodeCursor } from './cursor.js';

export const MAX_OPEN_TICKETS = 10;
const MAX_MESSAGES_PER_TICKET = 200;

export interface SupportDeps {
  tickets: Model<SupportTicketDoc>;
  feedback: Model<FeedbackDoc>;
  counters: Model<{ _id: string; value: number }>;
  users: UserModel;
  notifications: NotificationService;
  outbox: EmailOutbox;
  webBaseUrl: string;
  logger: Logger;
  now?: () => Date;
}

const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw errors.notFound();
  return new Types.ObjectId(id);
};

/** The user's view: no internal notes, no staff ids. */
function userTicketView(t: SupportTicketDoc) {
  return {
    id: t._id.toHexString(),
    number: t.number,
    subject: t.subject,
    category: t.category,
    status: t.status,
    lastMessageAt: t.lastMessageAt.toISOString(),
    awaitingReply: t.lastAuthor === 'user' && t.status === 'open',
    createdAt: t.createdAt.toISOString(),
    messages: t.messages
      .filter((m) => !m.internal)
      .map((m) => ({
        id: m._id.toHexString(),
        author: m.author,
        body: m.body,
        at: m.at.toISOString(),
      })),
  };
}

function staffTicketView(t: SupportTicketDoc, withMessages: boolean) {
  return {
    id: t._id.toHexString(),
    number: t.number,
    userId: t.userId.toHexString(),
    subject: t.subject,
    category: t.category,
    status: t.status,
    assigneeId: t.assigneeId?.toHexString() ?? null,
    lastAuthor: t.lastAuthor,
    lastMessageAt: t.lastMessageAt.toISOString(),
    messageCount: t.messages.length,
    createdAt: t.createdAt.toISOString(),
    ...(withMessages
      ? {
          messages: t.messages.map((m) => ({
            id: m._id.toHexString(),
            author: m.author,
            staffId: m.staffId?.toHexString() ?? null,
            body: m.body,
            internal: m.internal,
            at: m.at.toISOString(),
          })),
        }
      : {}),
  };
}

export class SupportService {
  constructor(private readonly deps: SupportDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private async nextNumber(): Promise<number> {
    const doc = await this.deps.counters
      .findOneAndUpdate(
        { _id: 'support_ticket' },
        { $inc: { value: 1 } },
        { upsert: true, returnDocument: 'after' },
      )
      .lean<{ value: number }>();
    return 1000 + doc.value;
  }

  // ----- User side ------------------------------------------------------------------------------

  async create(
    userId: string,
    input: { subject: string; message: string; category: TicketCategory },
  ) {
    const uid = oid(userId);
    const open = await this.deps.tickets.countDocuments({
      userId: uid,
      status: { $in: ['open', 'pending_user'] },
    });
    if (open >= MAX_OPEN_TICKETS) {
      throw errors.conflict('You have several open requests. Reply to one of those instead.');
    }
    const now = this.now();
    const doc = await this.deps.tickets.create({
      userId: uid,
      number: await this.nextNumber(),
      subject: input.subject,
      category: input.category,
      status: 'open',
      messages: [{ author: 'user', staffId: null, body: input.message, internal: false, at: now }],
      lastMessageAt: now,
      lastAuthor: 'user',
    });
    return userTicketView(doc.toObject());
  }

  async listMine(userId: string) {
    const docs = await this.deps.tickets
      .find({ userId: oid(userId) })
      .sort({ lastMessageAt: -1 })
      .limit(100)
      .lean<SupportTicketDoc[]>();
    return { items: docs.map(userTicketView) };
  }

  async getMine(userId: string, ticketId: string) {
    const doc = await this.deps.tickets
      .findOne({ _id: oid(ticketId), userId: oid(userId) })
      .lean<SupportTicketDoc>();
    if (!doc) throw errors.notFound();
    return userTicketView(doc);
  }

  async replyAsUser(userId: string, ticketId: string, body: string) {
    const now = this.now();
    const doc = await this.deps.tickets
      .findOneAndUpdate(
        {
          _id: oid(ticketId),
          userId: oid(userId),
          status: { $ne: 'closed' },
          [`messages.${MAX_MESSAGES_PER_TICKET - 1}`]: { $exists: false },
        },
        {
          $push: { messages: { author: 'user', staffId: null, body, internal: false, at: now } },
          $set: { lastMessageAt: now, lastAuthor: 'user', status: 'open' },
        },
        { returnDocument: 'after' },
      )
      .lean<SupportTicketDoc>();
    if (!doc) {
      const exists = await this.deps.tickets.exists({ _id: oid(ticketId), userId: oid(userId) });
      if (!exists) throw errors.notFound();
      throw errors.conflict('This request is closed. Open a new one.');
    }
    return userTicketView(doc);
  }

  async submitFeedback(
    userId: string,
    input: {
      rating: number;
      message?: string | undefined;
      screen?: string | undefined;
      appVersion?: string | undefined;
      platform?: string | undefined;
    },
  ) {
    const doc = await this.deps.feedback.create({
      userId: oid(userId),
      rating: input.rating,
      message: input.message ?? null,
      screen: input.screen ?? null,
      appVersion: input.appVersion ?? null,
      platform: input.platform ?? null,
      createdAt: this.now(),
    });
    return { id: doc._id.toHexString(), createdAt: doc.createdAt.toISOString() };
  }

  // ----- Staff side -----------------------------------------------------------------------------

  async queue(q: {
    status?: TicketStatus | undefined;
    category?: TicketCategory | undefined;
    assigneeId?: string | undefined;
    unassigned?: boolean | undefined;
    userId?: string | undefined;
    cursor?: string | undefined;
    limit: number;
  }) {
    const filter: Record<string, unknown> = {};
    if (q.status) filter.status = q.status;
    if (q.category) filter.category = q.category;
    if (q.assigneeId) filter.assigneeId = oid(q.assigneeId);
    if (q.unassigned) filter.assigneeId = null;
    if (q.userId) filter.userId = oid(q.userId);
    const c = decodeCursor(q.cursor);
    if (c) {
      filter.$or = [
        { lastMessageAt: { $lt: new Date(c.k as string) } },
        { lastMessageAt: new Date(c.k as string), _id: { $lt: new Types.ObjectId(c.id) } },
      ];
    }
    const docs = await this.deps.tickets
      .find(filter)
      .sort({ lastMessageAt: -1, _id: -1 })
      .limit(q.limit + 1)
      .lean<SupportTicketDoc[]>();
    const page = docs.slice(0, q.limit);
    const last = page.at(-1);
    const counts = await this.deps.tickets.aggregate<{ _id: TicketStatus; n: number }>([
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]);
    return {
      items: page.map((t) => staffTicketView(t, false)),
      nextCursor:
        docs.length > q.limit && last
          ? encodeCursor({ k: last.lastMessageAt.toISOString(), id: last._id.toHexString() })
          : null,
      countsByStatus: Object.fromEntries(
        TICKET_STATUSES.map((s) => [s, counts.find((r) => r._id === s)?.n ?? 0]),
      ) as Record<TicketStatus, number>,
    };
  }

  async getForStaff(ticketId: string) {
    const doc = await this.deps.tickets.findById(oid(ticketId)).lean<SupportTicketDoc>();
    if (!doc) throw errors.notFound();
    return staffTicketView(doc, true);
  }

  private async update(ticketId: string, filter: object, update: object) {
    const doc = await this.deps.tickets
      .findOneAndUpdate({ _id: oid(ticketId), ...filter }, update, { returnDocument: 'after' })
      .lean<SupportTicketDoc>();
    if (!doc) throw errors.notFound();
    return doc;
  }

  async assign(ticketId: string, assigneeId: string | null) {
    const before = await this.deps.tickets.findById(oid(ticketId), { assigneeId: 1 }).lean<{
      assigneeId: Types.ObjectId | null;
    }>();
    if (!before) throw errors.notFound();
    if (assigneeId) {
      const staff = await this.deps.users.exists({ _id: oid(assigneeId), role: { $ne: 'user' } });
      if (!staff)
        throw errors.validation([{ path: 'body.assigneeId', message: 'not a staff member' }]);
    }
    const doc = await this.update(
      ticketId,
      {},
      {
        $set: { assigneeId: assigneeId ? oid(assigneeId) : null },
      },
    );
    return {
      before: before.assigneeId?.toHexString() ?? null,
      ticket: staffTicketView(doc, true),
    };
  }

  async setStatus(ticketId: string, status: TicketStatus) {
    const before = await this.deps.tickets.findById(oid(ticketId), { status: 1 }).lean<{
      status: TicketStatus;
    }>();
    if (!before) throw errors.notFound();
    const doc = await this.update(ticketId, {}, { $set: { status } });
    return { before: before.status, ticket: staffTicketView(doc, true) };
  }

  /**
   * Staff reply (or internal note). A reply moves the ticket to `pending_user` and tells the
   * user by email and in their inbox; a note does neither.
   */
  async replyAsStaff(
    ticketId: string,
    staffId: string,
    input: { body: string; internal: boolean; status?: TicketStatus | undefined },
  ) {
    const now = this.now();
    const set: Record<string, unknown> = {};
    if (!input.internal) {
      set.lastMessageAt = now;
      set.lastAuthor = 'staff';
      set.status = input.status ?? 'pending_user';
    } else if (input.status) {
      set.status = input.status;
    }
    const doc = await this.update(
      ticketId,
      { [`messages.${MAX_MESSAGES_PER_TICKET - 1}`]: { $exists: false } },
      {
        $push: {
          messages: {
            author: 'staff',
            staffId: oid(staffId),
            body: input.body,
            internal: input.internal,
            at: now,
          },
        },
        ...(Object.keys(set).length ? { $set: set } : {}),
      },
    );
    if (!input.internal) await this.tellUser(doc);
    return staffTicketView(doc, true);
  }

  private async tellUser(t: SupportTicketDoc) {
    const userId = t.userId.toHexString();
    const link = `/support/tickets/${t._id.toHexString()}`;
    await this.deps.notifications
      .notify(userId, {
        category: 'support',
        code: 'support_reply',
        params: { number: t.number, subject: t.subject.slice(0, 80) },
        link,
        dedupKey: `support:${t._id.toHexString()}:${t.messages.length}`,
      })
      .catch((err: unknown) => {
        this.deps.logger.error({ err, ticket: t.number }, 'could not add support inbox item');
      });
    const user = await this.deps.users
      .findById(t.userId, { email: 1, locale: 1, status: 1 })
      .lean<{ email: string; locale: 'en' | 'hi'; status: string }>();
    if (!user || user.status !== 'active') return;
    await this.deps.outbox
      .enqueue({
        template: 'support_reply',
        to: user.email,
        locale: user.locale,
        data: { number: t.number, subject: t.subject, url: `${this.deps.webBaseUrl}${link}` },
      })
      .catch((err: unknown) => {
        this.deps.logger.error({ err, ticket: t.number }, 'could not queue support reply email');
      });
  }

  async listFeedback(q: {
    rating?: number | undefined;
    screen?: string | undefined;
    cursor?: string | undefined;
    limit: number;
  }) {
    const filter: Record<string, unknown> = {};
    if (q.rating) filter.rating = q.rating;
    if (q.screen) filter.screen = q.screen;
    const c = decodeCursor(q.cursor);
    if (c) filter._id = { $lt: new Types.ObjectId(c.id) };
    const docs = await this.deps.feedback
      .find(filter)
      .sort({ _id: -1 })
      .limit(q.limit + 1)
      .lean<FeedbackDoc[]>();
    const page = docs.slice(0, q.limit);
    const lastItem = page.at(-1);
    const avg = await this.deps.feedback.aggregate<{ avg: number; n: number }>([
      { $match: { createdAt: { $gte: new Date(this.now().getTime() - 30 * 86_400_000) } } },
      { $group: { _id: null, avg: { $avg: '$rating' }, n: { $sum: 1 } } },
    ]);
    return {
      items: page.map((f) => ({
        id: f._id.toHexString(),
        userId: f.userId.toHexString(),
        rating: f.rating,
        message: f.message,
        screen: f.screen,
        appVersion: f.appVersion,
        platform: f.platform,
        createdAt: f.createdAt.toISOString(),
      })),
      nextCursor:
        docs.length > q.limit && lastItem ? encodeCursor({ id: lastItem._id.toHexString() }) : null,
      last30Days: {
        count: avg[0]?.n ?? 0,
        averageRating: avg[0] ? Math.round(avg[0].avg * 100) / 100 : null,
      },
    };
  }

  // ----- Privacy (export / erasure) -------------------------------------------------------------

  async exportFor(userId: string) {
    const uid = oid(userId);
    const [tickets, feedback] = await Promise.all([
      this.deps.tickets.find({ userId: uid }).lean<SupportTicketDoc[]>(),
      this.deps.feedback.find({ userId: uid }).lean<FeedbackDoc[]>(),
    ]);
    return {
      tickets: tickets.map(userTicketView),
      feedback: feedback.map((f) => ({
        rating: f.rating,
        message: f.message,
        screen: f.screen,
        appVersion: f.appVersion,
        createdAt: f.createdAt.toISOString(),
      })),
    };
  }
}
