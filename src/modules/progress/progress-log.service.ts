import { createHash } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import type { Logger } from 'pino';
import { errors } from '../../core/http/errors.js';
import { addDays, dayNumber, localDateIn } from '../../engine/workout/session.js';
import type { ProfileService } from '../profile/profile.service.js';
import type { TrainingContextService } from '../workouts/training-context.js';
import {
  BODY_FIELDS,
  type BodyField,
  type BodyMetricDoc,
  type MetricSource,
  type SleepLogDoc,
  type StepLogDoc,
} from './progress.models.js';

/**
 * Body metrics, sleep and steps: offline-first logs with the same sync protocol as food logs
 * (ULID clientId, tombstones, last write wins by clientUpdatedAt). Steps are one value per
 * local date and source, so they are keyed by (localDate, source) instead of a clientId.
 */

export type LogSyncStatus = 'created' | 'updated' | 'unchanged' | 'stale' | 'rejected';
type FieldIssue = { path: string; message: string };

export interface BodyMetricInput extends Partial<Record<BodyField, number | undefined>> {
  clientId: string;
  measuredAt: Date;
  localDate?: string | undefined;
  note?: string | undefined;
  source: MetricSource;
  deleted?: boolean | undefined;
  clientUpdatedAt: Date;
}

export interface SleepInput {
  clientId: string;
  localDate?: string | undefined;
  hours: number;
  quality?: number | undefined;
  bedAt?: Date | undefined;
  wakeAt?: Date | undefined;
  source: MetricSource;
  deleted?: boolean | undefined;
  clientUpdatedAt: Date;
}

export interface StepInput {
  localDate: string;
  source: MetricSource;
  count: number;
  deleted?: boolean | undefined;
  clientUpdatedAt: Date;
}

export const MAX_AGE_DAYS = 730;
const MAX_FUTURE_MS = 36 * 3_600_000;
export const MAX_RANGE_DAYS = 400;
export const MAX_STEPS = 100_000;
export const MAX_NOTE = 280;
export const SLEEP_HOURS = { min: 0.5, max: 16 } as const;
const DAY_MS = 86_400_000;

const hashOf = (input: object) => {
  const { clientUpdatedAt: _ignored, ...rest } = input as { clientUpdatedAt?: unknown };
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
};
const stripUndefined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const BODY_KEYS = Object.keys(BODY_FIELDS) as BodyField[];

export function bodyMetricView(d: BodyMetricDoc) {
  return {
    id: d._id.toHexString(),
    clientId: d.clientId,
    measuredAt: d.measuredAt,
    localDate: d.localDate,
    ...Object.fromEntries(BODY_KEYS.map((k) => [k, d[k] ?? null])),
    note: d.note ?? null,
    source: d.source,
    deleted: d.deleted,
    updatedAt: d.updatedAt,
  } as {
    id: string;
    clientId: string;
    measuredAt: Date;
    localDate: string;
    note: string | null;
    source: MetricSource;
    deleted: boolean;
    updatedAt: Date;
  } & Record<BodyField, number | null>;
}

export function sleepView(d: SleepLogDoc) {
  return {
    id: d._id.toHexString(),
    clientId: d.clientId,
    localDate: d.localDate,
    hours: d.hours,
    quality: d.quality ?? null,
    bedAt: d.bedAt ?? null,
    wakeAt: d.wakeAt ?? null,
    source: d.source,
    deleted: d.deleted,
    updatedAt: d.updatedAt,
  };
}

/** One steps value per day: Health Connect wins over a manual entry for the same day. */
export function stepsPerDay(docs: readonly Pick<StepLogDoc, 'localDate' | 'source' | 'count'>[]) {
  const byDay = new Map<string, { localDate: string; count: number; source: MetricSource }>();
  for (const d of docs) {
    const prior = byDay.get(d.localDate);
    if (!prior || (prior.source === 'manual' && d.source === 'health_connect'))
      byDay.set(d.localDate, { localDate: d.localDate, count: d.count, source: d.source });
  }
  return [...byDay.values()].sort((a, b) => (a.localDate < b.localDate ? -1 : 1));
}

export class ProgressLogService {
  constructor(
    private readonly deps: {
      bodyMetrics: Model<BodyMetricDoc>;
      sleep: Model<SleepLogDoc>;
      steps: Model<StepLogDoc>;
      profiles: ProfileService;
      training: TrainingContextService;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private timeIssues(path: string, at: Date): FieldIssue[] {
    const now = this.now().getTime();
    if (at.getTime() > now + MAX_FUTURE_MS) return [{ path, message: 'is in the future' }];
    if (at.getTime() < now - MAX_AGE_DAYS * DAY_MS)
      return [{ path, message: `is more than ${MAX_AGE_DAYS} days ago` }];
    return [];
  }

  private dateIssues(path: string, localDate: string, today: string): FieldIssue[] {
    if (dayNumber(localDate) > dayNumber(today) + 1) return [{ path, message: 'is in the future' }];
    if (dayNumber(localDate) < dayNumber(today) - MAX_AGE_DAYS)
      return [{ path, message: `is more than ${MAX_AGE_DAYS} days ago` }];
    return [];
  }

  /** The device's local date, unless it is more than a day from the server's (user's time zone). */
  private static localDateFor(localDate: string | undefined, at: Date, timezone: string) {
    const server = localDateIn(timezone, at);
    if (localDate && Math.abs(dayNumber(localDate) - dayNumber(server)) <= 1) return localDate;
    return server;
  }

  private static rangeIssues(
    fields: Partial<Record<string, number | undefined>>,
    limits: Record<string, { min: number; max: number }>,
  ) {
    const issues: FieldIssue[] = [];
    for (const [k, lim] of Object.entries(limits)) {
      const v = fields[k];
      if (v !== undefined && !(v >= lim.min && v <= lim.max))
        issues.push({ path: k, message: `must be between ${lim.min} and ${lim.max}` });
    }
    return issues;
  }

  // ----- body metrics ------------------------------------------------------------------------
  private async upsertBody(uid: Types.ObjectId, input: BodyMetricInput, timezone: string) {
    const deleted = input.deleted === true;
    const issues = this.timeIssues('measuredAt', input.measuredAt);
    issues.push(
      ...ProgressLogService.rangeIssues(
        input as unknown as Partial<Record<string, number>>,
        BODY_FIELDS,
      ),
    );
    if (!deleted && !BODY_KEYS.some((k) => input[k] !== undefined))
      issues.push({ path: 'weightKg', message: 'at least one measurement is required' });
    if (input.note !== undefined && input.note.length > MAX_NOTE)
      issues.push({ path: 'note', message: `must be at most ${MAX_NOTE} characters` });
    if (issues.length)
      return {
        clientId: input.clientId,
        status: 'rejected' as LogSyncStatus,
        doc: null,
        errors: issues,
      };

    const existing = await this.deps.bodyMetrics
      .findOne({ userId: uid, clientId: input.clientId })
      .lean<BodyMetricDoc>();
    if (existing && existing.clientUpdatedAt.getTime() > input.clientUpdatedAt.getTime())
      return {
        clientId: input.clientId,
        status: 'stale' as LogSyncStatus,
        doc: existing,
        errors: [],
      };
    const localDate = ProgressLogService.localDateFor(input.localDate, input.measuredAt, timezone);
    const payloadHash = hashOf({ ...input, localDate, deleted });
    if (existing?.payloadHash === payloadHash)
      return {
        clientId: input.clientId,
        status: 'unchanged' as LogSyncStatus,
        doc: existing,
        errors: [],
      };
    const doc = stripUndefined({
      userId: uid,
      clientId: input.clientId,
      measuredAt: input.measuredAt,
      localDate,
      ...Object.fromEntries(BODY_KEYS.map((k) => [k, input[k]])),
      note: input.note?.trim() || undefined,
      source: input.source,
      deleted,
      clientUpdatedAt: input.clientUpdatedAt,
      payloadHash,
      schemaVersion: 1,
    });
    const saved = await this.deps.bodyMetrics
      .findOneAndReplace({ userId: uid, clientId: input.clientId }, doc, {
        upsert: true,
        returnDocument: 'after',
      })
      .lean<BodyMetricDoc>();
    return {
      clientId: input.clientId,
      status: (existing ? 'updated' : 'created') as LogSyncStatus,
      doc: saved,
      errors: [],
    };
  }

  // ----- sleep -------------------------------------------------------------------------------
  private async upsertSleep(
    uid: Types.ObjectId,
    input: SleepInput,
    timezone: string,
    today: string,
  ) {
    const deleted = input.deleted === true;
    const issues: FieldIssue[] = [];
    if (!(input.hours >= SLEEP_HOURS.min && input.hours <= SLEEP_HOURS.max))
      issues.push({
        path: 'hours',
        message: `must be between ${SLEEP_HOURS.min} and ${SLEEP_HOURS.max}`,
      });
    if (
      input.quality !== undefined &&
      !(Number.isInteger(input.quality) && input.quality >= 1 && input.quality <= 5)
    )
      issues.push({ path: 'quality', message: 'must be a whole number from 1 to 5' });
    if (input.wakeAt) issues.push(...this.timeIssues('wakeAt', input.wakeAt));
    if (input.bedAt && input.wakeAt) {
      const inBedH = (input.wakeAt.getTime() - input.bedAt.getTime()) / 3_600_000;
      if (inBedH <= 0 || inBedH > 20)
        issues.push({ path: 'wakeAt', message: 'must be after bedAt and within 20 hours' });
      else if (input.hours > inBedH + 0.1)
        issues.push({ path: 'hours', message: 'cannot exceed the time between bedAt and wakeAt' });
    } else if (input.bedAt) issues.push({ path: 'wakeAt', message: 'is required with bedAt' });
    if (!input.wakeAt && !input.localDate)
      issues.push({ path: 'localDate', message: 'is required without wakeAt' });
    const localDate = input.wakeAt
      ? ProgressLogService.localDateFor(input.localDate, input.wakeAt, timezone)
      : input.localDate;
    if (localDate && !input.wakeAt) issues.push(...this.dateIssues('localDate', localDate, today));
    if (issues.length || !localDate)
      return {
        clientId: input.clientId,
        status: 'rejected' as LogSyncStatus,
        doc: null,
        errors: issues,
      };

    const existing = await this.deps.sleep
      .findOne({ userId: uid, clientId: input.clientId })
      .lean<SleepLogDoc>();
    if (existing && existing.clientUpdatedAt.getTime() > input.clientUpdatedAt.getTime())
      return {
        clientId: input.clientId,
        status: 'stale' as LogSyncStatus,
        doc: existing,
        errors: [],
      };
    const payloadHash = hashOf({ ...input, localDate, deleted });
    if (existing?.payloadHash === payloadHash)
      return {
        clientId: input.clientId,
        status: 'unchanged' as LogSyncStatus,
        doc: existing,
        errors: [],
      };
    const saved = await this.deps.sleep
      .findOneAndReplace(
        { userId: uid, clientId: input.clientId },
        stripUndefined({
          userId: uid,
          clientId: input.clientId,
          localDate,
          hours: Math.round(input.hours * 100) / 100,
          quality: input.quality,
          bedAt: input.bedAt,
          wakeAt: input.wakeAt,
          source: input.source,
          deleted,
          clientUpdatedAt: input.clientUpdatedAt,
          payloadHash,
        }),
        { upsert: true, returnDocument: 'after' },
      )
      .lean<SleepLogDoc>();
    return {
      clientId: input.clientId,
      status: (existing ? 'updated' : 'created') as LogSyncStatus,
      doc: saved,
      errors: [],
    };
  }

  // ----- steps -------------------------------------------------------------------------------
  private async upsertSteps(uid: Types.ObjectId, input: StepInput, today: string) {
    const key = `${input.localDate}:${input.source}`;
    const issues = this.dateIssues('localDate', input.localDate, today);
    if (!(Number.isInteger(input.count) && input.count >= 0 && input.count <= MAX_STEPS))
      issues.push({ path: 'count', message: `must be a whole number from 0 to ${MAX_STEPS}` });
    if (issues.length) return { key, status: 'rejected' as LogSyncStatus, errors: issues };
    const filter = { userId: uid, localDate: input.localDate, source: input.source };
    const existing = await this.deps.steps.findOne(filter).lean<StepLogDoc>();
    if (existing && existing.clientUpdatedAt.getTime() > input.clientUpdatedAt.getTime())
      return { key, status: 'stale' as LogSyncStatus, errors: [] };
    const deleted = input.deleted === true;
    const payloadHash = hashOf({ ...input, deleted });
    if (existing?.payloadHash === payloadHash)
      return { key, status: 'unchanged' as LogSyncStatus, errors: [] };
    await this.deps.steps.findOneAndReplace(
      filter,
      {
        ...filter,
        count: input.count,
        deleted,
        clientUpdatedAt: input.clientUpdatedAt,
        payloadHash,
      },
      { upsert: true },
    );
    return { key, status: (existing ? 'updated' : 'created') as LogSyncStatus, errors: [] };
  }

  /** Batch upsert of offline entries. Idempotent per clientId (steps: per day and source). */
  async sync(
    userId: string,
    batch: { bodyMetrics: BodyMetricInput[]; sleep: SleepInput[]; steps: StepInput[] },
  ) {
    const uid = new Types.ObjectId(userId);
    const timezone = await this.deps.training.timezoneOf(userId);
    const today = localDateIn(timezone, this.now());
    const bodyResults = [];
    let weightTouched = false;
    for (const input of batch.bodyMetrics) {
      const r = await this.upsertBody(uid, input, timezone);
      if (
        (r.status === 'created' || r.status === 'updated') &&
        (input.weightKg !== undefined || input.deleted)
      )
        weightTouched = true;
      bodyResults.push({
        clientId: r.clientId,
        status: r.status,
        id: r.doc?._id.toHexString() ?? null,
        entry: r.doc ? bodyMetricView(r.doc) : null,
        errors: r.errors,
      });
    }
    const sleepResults = [];
    for (const input of batch.sleep) {
      const r = await this.upsertSleep(uid, input, timezone, today);
      sleepResults.push({
        clientId: r.clientId,
        status: r.status,
        id: r.doc?._id.toHexString() ?? null,
        entry: r.doc ? sleepView(r.doc) : null,
        errors: r.errors,
      });
    }
    const stepResults = [];
    for (const input of batch.steps) stepResults.push(await this.upsertSteps(uid, input, today));
    const profileWeightKg = weightTouched ? await this.syncProfileWeight(userId) : null;
    return { bodyResults, sleepResults, stepResults, profileWeightKg };
  }

  /** Latest live weigh-in (by measuredAt), or null. */
  async latestWeight(userId: string) {
    return this.deps.bodyMetrics
      .findOne({ userId: new Types.ObjectId(userId), deleted: false, weightKg: { $exists: true } })
      .sort({ measuredAt: -1, _id: -1 })
      .lean<BodyMetricDoc>();
  }

  /**
   * Copies the latest weigh-in into the profile, which recomputes targets through the
   * profile's onChange hook. A back-dated weigh-in older than the latest changes nothing.
   * Returns the profile weight after the call (null when there is no body section yet).
   */
  private async syncProfileWeight(userId: string): Promise<number | null> {
    const latest = await this.latestWeight(userId);
    try {
      const { sections } = await this.deps.profiles.context(userId);
      const body = sections.body as { currentWeightKg?: number } | undefined;
      if (!body) return null;
      if (!latest?.weightKg || body.currentWeightKg === latest.weightKg)
        return body.currentWeightKg ?? null;
      await this.deps.profiles.updateProfile(userId, {
        body: { ...body, currentWeightKg: latest.weightKg },
      });
      return latest.weightKg;
    } catch (err) {
      // The measurement is saved either way; the profile catches up on the next weigh-in.
      this.deps.logger.warn({ err, userId }, 'profile weight not updated from body metric');
      return null;
    }
  }

  private checkRange(from: string, to: string) {
    if (dayNumber(to) < dayNumber(from))
      throw errors.validation([{ path: 'query.to', message: 'must not be before from' }]);
    if (dayNumber(to) - dayNumber(from) + 1 > MAX_RANGE_DAYS)
      throw errors.validation([
        { path: 'query.to', message: `range is limited to ${MAX_RANGE_DAYS} days` },
      ]);
  }

  async defaultRange(userId: string, days: number) {
    const today = localDateIn(await this.deps.training.timezoneOf(userId), this.now());
    return { from: addDays(today, -(days - 1)), to: today };
  }

  async listBodyMetrics(userId: string, from: string, to: string) {
    this.checkRange(from, to);
    const uid = new Types.ObjectId(userId);
    const [docs, latest] = await Promise.all([
      this.deps.bodyMetrics
        .find({ userId: uid, deleted: false, localDate: { $gte: from, $lte: to } })
        .sort({ measuredAt: 1, _id: 1 })
        .lean<BodyMetricDoc[]>(),
      this.latestWeight(userId),
    ]);
    return {
      from,
      to,
      items: docs.map(bodyMetricView),
      latestWeight: latest ? bodyMetricView(latest) : null,
    };
  }

  async listSleep(userId: string, from: string, to: string) {
    this.checkRange(from, to);
    const docs = await this.deps.sleep
      .find({
        userId: new Types.ObjectId(userId),
        deleted: false,
        localDate: { $gte: from, $lte: to },
      })
      .sort({ localDate: 1, _id: 1 })
      .lean<SleepLogDoc[]>();
    return { from, to, items: docs.map(sleepView) };
  }

  async listSteps(userId: string, from: string, to: string) {
    this.checkRange(from, to);
    const docs = await this.stepDocs(userId, from, to);
    return { from, to, days: stepsPerDay(docs) };
  }

  stepDocs(userId: string, from: string, to: string) {
    return this.deps.steps
      .find(
        { userId: new Types.ObjectId(userId), deleted: false, localDate: { $gte: from, $lte: to } },
        { localDate: 1, source: 1, count: 1 },
      )
      .lean<Pick<StepLogDoc, 'localDate' | 'source' | 'count'>[]>();
  }

  /** Deletes by id, keeping a tombstone so offline copies sync the delete. */
  async removeBodyMetric(userId: string, id: string): Promise<void> {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Measurement not found.');
    const now = this.now();
    const res = await this.deps.bodyMetrics.updateOne(
      { _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId), deleted: false },
      { $set: { deleted: true, clientUpdatedAt: now, payloadHash: `deleted:${now.getTime()}` } },
    );
    if (!res.matchedCount) throw errors.notFound('Measurement not found.');
    await this.syncProfileWeight(userId);
  }

  async removeSleep(userId: string, id: string): Promise<void> {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Sleep log not found.');
    const now = this.now();
    const res = await this.deps.sleep.updateOne(
      { _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId), deleted: false },
      { $set: { deleted: true, clientUpdatedAt: now, payloadHash: `deleted:${now.getTime()}` } },
    );
    if (!res.matchedCount) throw errors.notFound('Sleep log not found.');
  }

  /** Account deletion. */
  async deleteForUser(userId: string): Promise<void> {
    const uid = new Types.ObjectId(userId);
    await this.deps.bodyMetrics.deleteMany({ userId: uid });
    await this.deps.sleep.deleteMany({ userId: uid });
    await this.deps.steps.deleteMany({ userId: uid });
  }
}
