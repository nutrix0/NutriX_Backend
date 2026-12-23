import { Types, type Model } from 'mongoose';
import type { Logger } from 'pino';
import { errors } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import { inQuietHours, localTimeIn } from '../../engine/progress/time.js';
import {
  NOTIFICATION_CATEGORIES,
  type CategoryPref,
  type NotificationCategory,
  type NotificationDoc,
  type NotificationPreferencesDoc,
  type PushTokenDoc,
  type PushState,
} from './notification.models.js';
import { notificationText } from './progress.messages.js';
import { EXPO_TOKEN, type PushMessage, type PushSender } from './push.js';

/**
 * Inbox, preferences, push tokens and delivery. Everything that is sent goes through `notify`:
 * it applies the category opt-in, the de-dup key and quiet hours (push is deferred until they
 * end; reminders are dropped instead, see ReminderService).
 */

export const REMINDER_CATEGORIES = [
  'workout_reminder',
  'meal_logging_reminder',
  'water_reminder',
] as const;
export type ReminderCategory = (typeof REMINDER_CATEGORIES)[number];

/** Push is opt-in per category; reminders are off until the user turns them on. */
export const DEFAULT_PREFERENCES: {
  categories: Record<NotificationCategory, CategoryPref>;
  quietHours: { start: string; end: string };
} = {
  categories: {
    workout_reminder: { enabled: false, push: false, time: '07:00' },
    meal_logging_reminder: { enabled: false, push: false, time: '20:00' },
    water_reminder: { enabled: false, push: false, time: '15:00' },
    weekly_report: { enabled: true, push: false, time: null },
    achievements: { enabled: true, push: false, time: null },
    coach: { enabled: true, push: false, time: null },
    support: { enabled: true, push: false, time: null },
    announcements: { enabled: true, push: false, time: null },
    offers: { enabled: false, push: false, time: null },
  },
  quietHours: { start: '22:00', end: '07:00' },
};

export const MAX_TOKENS_PER_USER = 10;
/** A push deferred by quiet hours is dropped after this long. */
const DEFERRED_MAX_AGE_MS = 24 * 3_600_000;
export const INBOX_PAGE_MAX = 50;

export interface UserLite {
  _id: Types.ObjectId;
  timezone?: string;
  locale?: Locale;
  status?: string;
}

export interface NotifyInput {
  category: NotificationCategory;
  code: string;
  params?: Record<string, string | number>;
  link?: string;
  dedupKey?: string;
  /** Push now even inside quiet hours is never allowed; `deferPush: false` drops it instead. */
  deferPush?: boolean;
  /** false: inbox only, never a push (e.g. promotions for people who didn't opt in). */
  push?: boolean;
}

type PrefsPatch = {
  categories?: Partial<Record<NotificationCategory, Partial<CategoryPref>>>;
  quietHours?: { start: string; end: string };
};

const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;

export class NotificationService {
  constructor(
    private readonly deps: {
      notifications: Model<NotificationDoc>;
      preferences: Model<NotificationPreferencesDoc>;
      tokens: Model<PushTokenDoc>;
      users: Model<UserLite>;
      push: PushSender;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  // ----- preferences -------------------------------------------------------------------------
  async preferences(userId: string) {
    const doc = await this.deps.preferences
      .findOne({ userId: new Types.ObjectId(userId) })
      .lean<NotificationPreferencesDoc>();
    return NotificationService.merge(doc);
  }

  private static merge(doc: Pick<NotificationPreferencesDoc, 'categories' | 'quietHours'> | null) {
    const categories = Object.fromEntries(
      NOTIFICATION_CATEGORIES.map((c) => [
        c,
        { ...DEFAULT_PREFERENCES.categories[c], ...(doc?.categories[c] ?? {}) },
      ]),
    ) as Record<NotificationCategory, CategoryPref>;
    return { categories, quietHours: doc?.quietHours ?? DEFAULT_PREFERENCES.quietHours };
  }

  async updatePreferences(userId: string, patch: PrefsPatch) {
    const current = await this.preferences(userId);
    const categories = { ...current.categories };
    for (const [c, p] of Object.entries(patch.categories ?? {}) as [
      NotificationCategory,
      Partial<CategoryPref>,
    ][]) {
      const merged = { ...categories[c], ...p };
      // Event categories have no time; reminders always keep one.
      if (!(REMINDER_CATEGORIES as readonly string[]).includes(c)) merged.time = null;
      else if (!merged.time) merged.time = DEFAULT_PREFERENCES.categories[c].time;
      categories[c] = merged;
    }
    const quietHours = patch.quietHours ?? current.quietHours;
    await this.deps.preferences.updateOne(
      { userId: new Types.ObjectId(userId) },
      { $set: { categories, quietHours } },
      { upsert: true },
    );
    return { categories, quietHours };
  }

  // ----- push tokens -------------------------------------------------------------------------
  async registerToken(userId: string, token: string, platform: PushTokenDoc['platform']) {
    if (!EXPO_TOKEN.test(token))
      throw errors.validation([{ path: 'body.token', message: 'must be an Expo push token' }]);
    const uid = new Types.ObjectId(userId);
    const now = this.now();
    // A device that signs in to another account moves its token to that account.
    await this.deps.tokens.updateOne(
      { token },
      { $set: { userId: uid, platform, lastSeenAt: now } },
      { upsert: true },
    );
    const extra = await this.deps.tokens
      .find({ userId: uid }, { _id: 1 })
      .sort({ lastSeenAt: -1, _id: -1 })
      .skip(MAX_TOKENS_PER_USER)
      .lean();
    if (extra.length) await this.deps.tokens.deleteMany({ _id: { $in: extra.map((t) => t._id) } });
    return { token, platform, registeredAt: now };
  }

  async unregisterToken(userId: string, token: string) {
    await this.deps.tokens.deleteOne({ token, userId: new Types.ObjectId(userId) });
  }

  // ----- inbox -------------------------------------------------------------------------------
  view(n: NotificationDoc, locale: Locale) {
    const text = notificationText(n.code, n.params, locale);
    return {
      id: n._id.toHexString(),
      category: n.category,
      code: n.code,
      title: text.title,
      body: text.body,
      link: n.link ?? null,
      read: !!n.readAt,
      readAt: n.readAt ?? null,
      createdAt: n.createdAt,
    };
  }

  async list(
    userId: string,
    locale: Locale,
    opts: { cursor?: string | undefined; limit?: number | undefined },
  ) {
    const uid = new Types.ObjectId(userId);
    const limit = Math.min(INBOX_PAGE_MAX, Math.max(1, opts.limit ?? 20));
    const filter: Record<string, unknown> = { userId: uid };
    if (opts.cursor) {
      const c = NotificationService.decodeCursor(opts.cursor);
      filter.$or = [{ createdAt: { $lt: c.at } }, { createdAt: c.at, _id: { $lt: c.id } }];
    }
    const [docs, unread] = await Promise.all([
      this.deps.notifications
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .lean<NotificationDoc[]>(),
      this.unreadCount(userId),
    ]);
    const page = docs.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((n) => this.view(n, locale)),
      unreadCount: unread,
      nextCursor: docs.length > limit && last ? NotificationService.encodeCursor(last) : null,
    };
  }

  private static encodeCursor(n: Pick<NotificationDoc, 'createdAt' | '_id'>) {
    return Buffer.from(`${n.createdAt.getTime()}.${n._id.toHexString()}`).toString('base64url');
  }

  private static decodeCursor(cursor: string) {
    const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
    if (!at || !id || !/^\d+$/.test(at) || !Types.ObjectId.isValid(id))
      throw errors.validation([{ path: 'query.cursor', message: 'is not a valid cursor' }]);
    return { at: new Date(Number(at)), id: new Types.ObjectId(id) };
  }

  unreadCount(userId: string) {
    return this.deps.notifications.countDocuments({
      userId: new Types.ObjectId(userId),
      readAt: { $exists: false },
    });
  }

  async markRead(userId: string, id: string) {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Notification not found.');
    const filter = { _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) };
    const res = await this.deps.notifications.updateOne(
      { ...filter, readAt: { $exists: false } },
      { $set: { readAt: this.now() } },
    );
    if (!res.matchedCount && !(await this.deps.notifications.exists(filter)))
      throw errors.notFound('Notification not found.');
    return { unreadCount: await this.unreadCount(userId) };
  }

  async markAllRead(userId: string) {
    const res = await this.deps.notifications.updateMany(
      { userId: new Types.ObjectId(userId), readAt: { $exists: false } },
      { $set: { readAt: this.now() } },
    );
    return { marked: res.modifiedCount, unreadCount: 0 };
  }

  // ----- delivery ----------------------------------------------------------------------------
  private async userLite(userId: string) {
    return this.deps.users.findById(userId, { timezone: 1, locale: 1, status: 1 }).lean<UserLite>();
  }

  /**
   * Creates an inbox item and pushes it if the user opted in. Returns null when the category is
   * off, the user is not active, or the de-dup key was already used.
   */
  async notify(userId: string, input: NotifyInput): Promise<NotificationDoc | null> {
    const [user, prefs] = await Promise.all([this.userLite(userId), this.preferences(userId)]);
    if (!user || (user.status && user.status !== 'active')) return null;
    const pref = prefs.categories[input.category];
    if (!pref.enabled) return null;
    const now = this.now();
    const local = localTimeIn(user.timezone ?? 'Asia/Kolkata', now);
    const quiet = inQuietHours(local.minuteOfDay, prefs.quietHours);
    const hasTokens =
      input.push !== false &&
      pref.push &&
      (await this.deps.tokens.exists({ userId: user._id })) !== null;
    let push: PushState = 'none';
    if (hasTokens) push = quiet ? (input.deferPush === false ? 'skipped' : 'deferred') : 'none';
    let doc: NotificationDoc;
    try {
      const created = await this.deps.notifications.create({
        userId: user._id,
        category: input.category,
        code: input.code,
        params: input.params ?? {},
        ...(input.link ? { link: input.link } : {}),
        ...(input.dedupKey ? { dedupKey: input.dedupKey } : {}),
        push,
        createdAt: now,
      });
      doc = created.toObject();
    } catch (err) {
      if (isDuplicateKey(err)) return null;
      throw err;
    }
    if (hasTokens && !quiet) doc.push = await this.deliver(doc, user.locale ?? 'en');
    return doc;
  }

  /** Sends one notification to all of the user's devices; removes tokens Expo reports as gone. */
  private async deliver(n: NotificationDoc, locale: Locale): Promise<PushState> {
    const tokens = await this.deps.tokens
      .find({ userId: n.userId }, { token: 1 })
      .lean<PushTokenDoc[]>();
    if (!tokens.length) {
      await this.deps.notifications.updateOne({ _id: n._id }, { $set: { push: 'skipped' } });
      return 'skipped';
    }
    const text = notificationText(n.code, n.params, locale);
    const messages: PushMessage[] = tokens.map((t) => ({
      to: t.token,
      title: text.title,
      body: text.body,
      sound: 'default',
      channelId: n.category,
      data: {
        notificationId: n._id.toHexString(),
        category: n.category,
        ...(n.link ? { link: n.link } : {}),
      },
    }));
    let state: PushState = 'failed';
    try {
      const tickets = await this.deps.push.send(messages);
      const gone: string[] = [];
      if (tickets.some((t) => t.status === 'ok')) state = 'sent';
      tickets.forEach((t, i) => {
        if (t.status === 'error' && t.details?.error === 'DeviceNotRegistered') {
          const token = messages[i]?.to;
          if (token) gone.push(token);
        }
      });
      if (gone.length) await this.deps.tokens.deleteMany({ token: { $in: gone } });
    } catch (err) {
      this.deps.logger.warn({ err, notificationId: n._id.toHexString() }, 'push send failed');
    }
    await this.deps.notifications.updateOne(
      { _id: n._id },
      { $set: { push: state, ...(state === 'sent' ? { pushedAt: this.now() } : {}) } },
    );
    return state;
  }

  /** Sends pushes deferred by quiet hours once they are over; drops ones older than a day. */
  async flushDeferred(): Promise<{ sent: number; dropped: number }> {
    const now = this.now();
    const cutoff = new Date(now.getTime() - DEFERRED_MAX_AGE_MS);
    const dropped = await this.deps.notifications.updateMany(
      { push: 'deferred', createdAt: { $lt: cutoff } },
      { $set: { push: 'skipped' } },
    );
    const pending = await this.deps.notifications
      .find({ push: 'deferred' })
      .sort({ createdAt: 1 })
      .limit(500)
      .lean<NotificationDoc[]>();
    let sent = 0;
    const cache = new Map<string, { user: UserLite | null; quiet: boolean }>();
    for (const n of pending) {
      const key = n.userId.toHexString();
      let entry = cache.get(key);
      if (!entry) {
        const [user, prefs] = await Promise.all([this.userLite(key), this.preferences(key)]);
        const local = localTimeIn(user?.timezone ?? 'Asia/Kolkata', now);
        entry = { user, quiet: inQuietHours(local.minuteOfDay, prefs.quietHours) };
        cache.set(key, entry);
      }
      if (entry.quiet) continue;
      if (!entry.user || (entry.user.status && entry.user.status !== 'active')) {
        await this.deps.notifications.updateOne({ _id: n._id }, { $set: { push: 'skipped' } });
        continue;
      }
      if ((await this.deliver(n, entry.user.locale ?? 'en')) === 'sent') sent += 1;
    }
    return { sent, dropped: dropped.modifiedCount };
  }

  /** Account deletion. */
  async deleteForUser(userId: string): Promise<void> {
    const uid = new Types.ObjectId(userId);
    await this.deps.notifications.deleteMany({ userId: uid });
    await this.deps.preferences.deleteMany({ userId: uid });
    await this.deps.tokens.deleteMany({ userId: uid });
  }
}
