import { Types, type Model } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';
import type { NotificationService } from '../progress/notification.service.js';
import type { UserModel } from '../users/user.model.js';
import type { CampaignDoc, CampaignSegment } from './admin.models.js';
import { decodeCursor, encodeCursor } from './cursor.js';

/**
 * Staff notification campaigns. Everyone in the segment gets an inbox item; pushes go only to
 * people who allow them for the category. Promotional campaigns push only to people who opted
 * into "offers" AND gave marketing-push consent; the others get the inbox item without a push.
 * Quiet hours are respected by the notification service (pushes then are deferred).
 */

export const CAMPAIGN_BATCH_SIZE = 200;

interface Profiles {
  find(filter: object, projection: object): { lean<T>(): Promise<T> };
}

export interface CampaignDeps {
  campaigns: Model<CampaignDoc>;
  users: UserModel;
  profiles: Profiles;
  entitlements: Pick<EntitlementService, 'tierOf'>;
  consents: Pick<ConsentService, 'isGranted'>;
  notifications: Pick<NotificationService, 'notify' | 'preferences'>;
  /** Wakes the worker to send now (BullMQ job); absent in tests, which call runBatch. */
  enqueueSend?: (campaignId: string) => Promise<void>;
  /** Pause between batches (rate limit on push). */
  batchPauseMs?: number;
  logger: Logger;
  now?: () => Date;
}

export interface CampaignInput {
  name: string;
  title: { en: string; hi?: string | null | undefined };
  body: { en: string; hi?: string | null | undefined };
  link?: string | null | undefined;
  promotional: boolean;
  push: boolean;
  segment: Partial<CampaignSegment>;
}

interface UserLite {
  _id: Types.ObjectId;
  locale: 'en' | 'hi';
}

const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw errors.notFound();
  return new Types.ObjectId(id);
};

export function campaignView(c: CampaignDoc) {
  return {
    id: c._id.toHexString(),
    name: c.name,
    title: c.title,
    body: c.body,
    link: c.link,
    promotional: c.promotional,
    push: c.push,
    segment: c.segment,
    status: c.status,
    scheduledFor: c.scheduledFor?.toISOString() ?? null,
    startedAt: c.startedAt?.toISOString() ?? null,
    finishedAt: c.finishedAt?.toISOString() ?? null,
    counts: c.counts,
    createdBy: c.createdBy.toHexString(),
    error: c.error,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

const normalizeSegment = (s: Partial<CampaignSegment>): CampaignSegment => ({
  tiers: [...new Set(s.tiers ?? [])],
  locales: [...new Set(s.locales ?? [])],
  inactiveDays: s.inactiveDays ?? null,
  onboardingIncomplete: s.onboardingIncomplete ?? false,
});

export class CampaignService {
  constructor(private readonly deps: CampaignDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  async create(actorId: string, input: CampaignInput) {
    const doc = await this.deps.campaigns.create({
      name: input.name,
      title: { en: input.title.en, hi: input.title.hi ?? null },
      body: { en: input.body.en, hi: input.body.hi ?? null },
      link: input.link ?? null,
      promotional: input.promotional,
      push: input.push,
      segment: normalizeSegment(input.segment),
      status: 'draft',
      createdBy: new Types.ObjectId(actorId),
    });
    return campaignView(doc.toObject());
  }

  async list(q: { cursor?: string | undefined; limit: number }) {
    const c = decodeCursor(q.cursor);
    const docs = await this.deps.campaigns
      .find(c ? { _id: { $lt: new Types.ObjectId(c.id) } } : {})
      .sort({ _id: -1 })
      .limit(q.limit + 1)
      .lean<CampaignDoc[]>();
    const page = docs.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map(campaignView),
      nextCursor:
        docs.length > q.limit && last ? encodeCursor({ id: last._id.toHexString() }) : null,
    };
  }

  async get(id: string) {
    const doc = await this.deps.campaigns.findById(oid(id)).lean<CampaignDoc>();
    if (!doc) throw errors.notFound();
    return doc;
  }

  async update(id: string, input: Partial<CampaignInput>) {
    const set: Record<string, unknown> = {};
    if (input.name !== undefined) set.name = input.name;
    if (input.title) set.title = { en: input.title.en, hi: input.title.hi ?? null };
    if (input.body) set.body = { en: input.body.en, hi: input.body.hi ?? null };
    if (input.link !== undefined) set.link = input.link;
    if (input.promotional !== undefined) set.promotional = input.promotional;
    if (input.push !== undefined) set.push = input.push;
    if (input.segment) set.segment = normalizeSegment(input.segment);
    const doc = await this.deps.campaigns
      .findOneAndUpdate(
        { _id: oid(id), status: 'draft' },
        { $set: set },
        { returnDocument: 'after' },
      )
      .lean<CampaignDoc>();
    if (!doc) {
      await this.get(id);
      throw errors.conflict('Only draft campaigns can be edited. Cancel it first.');
    }
    return campaignView(doc);
  }

  /** Users matching the segment's database filters (tier and onboarding are checked per batch). */
  private userFilter(segment: CampaignSegment, after: Types.ObjectId | null) {
    const filter: Record<string, unknown> = { role: 'user', status: 'active' };
    if (segment.locales.length) filter.locale = { $in: segment.locales };
    if (segment.inactiveDays) {
      const cutoff = new Date(this.now().getTime() - segment.inactiveDays * 86_400_000);
      filter.$or = [
        { lastActiveAt: { $lt: cutoff } },
        { lastActiveAt: { $exists: false }, createdAt: { $lt: cutoff } },
      ];
    }
    if (after) filter._id = { $gt: after };
    return filter;
  }

  /** Narrows a batch by tier and onboarding state. */
  private async refine(segment: CampaignSegment, users: UserLite[]): Promise<UserLite[]> {
    let out = users;
    if (segment.onboardingIncomplete && out.length) {
      const profiles = await this.deps.profiles
        .find(
          { userId: { $in: out.map((u) => u._id) }, 'onboarding.completedAt': { $ne: null } },
          { userId: 1 },
        )
        .lean<{ userId: Types.ObjectId }[]>();
      const done = new Set(profiles.map((p) => p.userId.toHexString()));
      out = out.filter((u) => !done.has(u._id.toHexString()));
    }
    if (segment.tiers.length === 1) {
      const want = segment.tiers[0];
      const tiers = await Promise.all(
        out.map((u) => this.deps.entitlements.tierOf(u._id.toHexString())),
      );
      out = out.filter((_, i) => tiers[i] === want);
    }
    return out;
  }

  private async batch(segment: CampaignSegment, after: Types.ObjectId | null) {
    const raw = await this.deps.users
      .find(this.userFilter(segment, after), { locale: 1 })
      .sort({ _id: 1 })
      .limit(CAMPAIGN_BATCH_SIZE)
      .lean<UserLite[]>();
    return { raw, users: await this.refine(segment, raw) };
  }

  /** How many people a segment reaches now (and how many would get a push). */
  async dryRun(input: Pick<CampaignInput, 'segment' | 'promotional' | 'push'>) {
    const segment = normalizeSegment(input.segment);
    let after: Types.ObjectId | null = null;
    let targeted = 0;
    let pushEligible = 0;
    for (;;) {
      const { raw, users } = await this.batch(segment, after);
      targeted += users.length;
      if (input.push) {
        for (const u of users)
          if (await this.pushAllowed(u._id.toHexString(), input.promotional)) pushEligible += 1;
      }
      const last = raw.at(-1);
      if (raw.length < CAMPAIGN_BATCH_SIZE || !last) break;
      after = last._id;
    }
    return { targeted, pushEligible };
  }

  /** Category push setting, plus offers opt-in and marketing consent for promotions. */
  private async pushAllowed(userId: string, promotional: boolean): Promise<boolean> {
    const prefs = await this.deps.notifications.preferences(userId);
    if (!promotional)
      return prefs.categories.announcements.enabled && prefs.categories.announcements.push;
    const offers = prefs.categories.offers;
    if (!offers.enabled || !offers.push) return false;
    return this.deps.consents.isGranted(userId, 'marketing_push');
  }

  async schedule(id: string, at: Date | null) {
    const now = this.now();
    const when = at && at.getTime() > now.getTime() ? at : now;
    const doc = await this.deps.campaigns
      .findOneAndUpdate(
        { _id: oid(id), status: 'draft' },
        { $set: { status: 'scheduled', scheduledFor: when } },
        { returnDocument: 'after' },
      )
      .lean<CampaignDoc>();
    if (!doc) {
      await this.get(id);
      throw errors.conflict('Only draft campaigns can be scheduled.');
    }
    if (when.getTime() <= now.getTime()) await this.deps.enqueueSend?.(id);
    return campaignView(doc);
  }

  async cancel(id: string) {
    const doc = await this.deps.campaigns
      .findOneAndUpdate(
        { _id: oid(id), status: { $in: ['draft', 'scheduled', 'sending'] } },
        { $set: { status: 'cancelled', finishedAt: this.now() } },
        { returnDocument: 'after' },
      )
      .lean<CampaignDoc>();
    if (!doc) {
      await this.get(id);
      throw errors.conflict('This campaign has already finished.');
    }
    return campaignView(doc);
  }

  /** Scheduler tick: starts campaigns whose time has come. Returns their ids. */
  async due(): Promise<string[]> {
    const docs = await this.deps.campaigns
      .find(
        {
          $or: [
            { status: 'scheduled', scheduledFor: { $lte: this.now() } },
            // A sending campaign whose worker died: resume from its cursor.
            { status: 'sending', updatedAt: { $lt: new Date(this.now().getTime() - 10 * 60_000) } },
          ],
        },
        { _id: 1 },
      )
      .lean<{ _id: Types.ObjectId }[]>();
    return docs.map((d) => d._id.toHexString());
  }

  /**
   * Sends one batch. Returns true while more remain. Safe to run twice (dedup key per user),
   * and stops when the campaign is cancelled.
   */
  async runBatch(id: string): Promise<boolean> {
    const now = this.now();
    const started = await this.deps.campaigns
      .findOneAndUpdate(
        {
          _id: oid(id),
          $or: [{ status: 'scheduled', scheduledFor: { $lte: now } }, { status: 'sending' }],
        },
        { $set: { status: 'sending' } },
        { returnDocument: 'after' },
      )
      .lean<CampaignDoc>();
    if (!started) return false;
    if (!started.startedAt) {
      await this.deps.campaigns.updateOne(
        { _id: started._id, startedAt: null },
        { $set: { startedAt: now } },
      );
    }
    const { raw, users } = await this.batch(started.segment, started.cursor);
    let inbox = 0;
    let push = 0;
    let skipped = 0;
    const params = {
      title__en: started.title.en,
      title__hi: started.title.hi ?? started.title.en,
      body__en: started.body.en,
      body__hi: started.body.hi ?? started.body.en,
    };
    for (const u of users) {
      const userId = u._id.toHexString();
      const allowPush = started.push && (await this.pushAllowed(userId, started.promotional));
      const optedIntoOffers = started.promotional && allowPush;
      try {
        const n = await this.deps.notifications.notify(userId, {
          category: optedIntoOffers ? 'offers' : 'announcements',
          code: 'campaign',
          params,
          ...(started.link ? { link: started.link } : {}),
          dedupKey: `campaign:${id}:${userId}`,
          push: allowPush,
        });
        if (!n) skipped += 1;
        else {
          inbox += 1;
          if (n.push === 'sent' || n.push === 'deferred') push += 1;
        }
      } catch (err) {
        skipped += 1;
        this.deps.logger.warn({ err, campaignId: id }, 'campaign notification failed');
      }
    }
    const done = raw.length < CAMPAIGN_BATCH_SIZE;
    const res = await this.deps.campaigns.updateOne(
      { _id: started._id, status: 'sending' },
      {
        $inc: {
          'counts.targeted': users.length,
          'counts.inbox': inbox,
          'counts.push': push,
          'counts.skipped': skipped,
        },
        $set: {
          cursor: raw.at(-1)?._id ?? started.cursor,
          ...(done ? { status: 'sent', finishedAt: this.now() } : {}),
        },
      },
    );
    if (res.modifiedCount === 0) return false; // cancelled meanwhile
    if (!done && this.deps.batchPauseMs) {
      await new Promise((r) => setTimeout(r, this.deps.batchPauseMs));
    }
    return !done;
  }

  /** Worker job: send every batch. */
  async send(id: string): Promise<void> {
    try {
      while (await this.runBatch(id)) {
        /* next batch */
      }
    } catch (err) {
      this.deps.logger.error({ err, campaignId: id }, 'campaign send failed');
      await this.deps.campaigns.updateOne(
        { _id: oid(id), status: 'sending' },
        { $set: { status: 'failed', error: 'Sending stopped on an error; see server logs.' } },
      );
      throw err;
    }
  }
}
