import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import type { Locale } from '../../core/http/locale.js';
import { e1rm, isWorkingSet } from '../../engine/workout/progression.js';
import {
  addDays,
  dayNumber,
  localDateIn,
  prTimeline,
  sessionTotals,
  weekdayOf,
  type PrEvent,
} from '../../engine/workout/session.js';
import type { Muscle, PrType, SetType } from '../../engine/workout/vocab.js';
import type { ExerciseLibrary } from './exercise-library.js';
import type { PersonalRecordDoc, PersonalRecordModel } from './personal-record.model.js';
import type { TrainingContextService } from './training-context.js';
import type { WorkoutPlanModel } from './workout-plan.model.js';
import type {
  SessionStatus,
  WorkoutSessionDoc,
  WorkoutSessionModel,
} from './workout-session.model.js';

export interface SetInput {
  clientSetId: string;
  setType: SetType;
  weightKg?: number | undefined;
  reps?: number | undefined;
  durationSec?: number | undefined;
  distanceM?: number | undefined;
  rpe?: number | undefined;
  completedAt?: Date | undefined;
}

export interface SessionInput {
  clientId: string;
  planId?: string | undefined;
  dayIndex?: number | undefined;
  localDate?: string | undefined;
  startedAt: Date;
  endedAt?: Date | undefined;
  status: SessionStatus;
  exercises: {
    exerciseId: string;
    itemId?: string | undefined;
    notes?: string | undefined;
    sets: SetInput[];
  }[];
  perceivedEffort?: number | undefined;
  mood?: number | undefined;
  notes?: string | undefined;
  clientUpdatedAt: Date;
}

export type SyncStatus = 'created' | 'updated' | 'unchanged' | 'stale' | 'rejected';

export interface SyncResult {
  clientId: string;
  status: SyncStatus;
  id: string | null;
  totals: WorkoutSessionDoc['totals'] | null;
  errors: { path: string; message: string }[];
}

export interface NewRecordView {
  exerciseId: string;
  exerciseName: string;
  type: PrType;
  value: number;
  unit: PrEvent['unit'];
  sessionId: string;
  clientId: string;
}

/** Sessions can be logged up to this far back (late syncs of old offline data). */
const MAX_AGE_DAYS = 730;
/** A device clock may run a little ahead. */
const MAX_FUTURE_MS = 36 * 3_600_000;
const MAX_SESSION_HOURS = 12;

export class WorkoutSessionService {
  constructor(
    private readonly deps: {
      model: WorkoutSessionModel;
      records: PersonalRecordModel;
      plans: WorkoutPlanModel;
      library: ExerciseLibrary;
      context: TrainingContextService;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private static hash(input: SessionInput): string {
    const { clientUpdatedAt: _ignored, ...rest } = input;
    return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
  }

  /** Checks one session; returns field errors (empty when valid). */
  private async check(input: SessionInput): Promise<{ path: string; message: string }[]> {
    const issues: { path: string; message: string }[] = [];
    const now = this.now().getTime();
    const started = input.startedAt.getTime();
    if (started > now + MAX_FUTURE_MS)
      issues.push({ path: 'startedAt', message: 'is in the future' });
    if (started < now - MAX_AGE_DAYS * 86_400_000) {
      issues.push({ path: 'startedAt', message: `is more than ${MAX_AGE_DAYS} days ago` });
    }
    if (input.endedAt) {
      const ended = input.endedAt.getTime();
      if (ended < started) issues.push({ path: 'endedAt', message: 'is before startedAt' });
      if (ended - started > MAX_SESSION_HOURS * 3_600_000) {
        issues.push({
          path: 'endedAt',
          message: `is more than ${MAX_SESSION_HOURS} hours after startedAt`,
        });
      }
    } else if (input.status === 'completed') {
      issues.push({ path: 'endedAt', message: 'is required for a completed session' });
    }
    const seenSets = new Set<string>();
    for (const [i, e] of input.exercises.entries()) {
      const ex = await this.deps.library.byId(e.exerciseId);
      if (!ex) {
        issues.push({ path: `exercises.${i}.exerciseId`, message: 'unknown exercise' });
        continue;
      }
      for (const [j, set] of e.sets.entries()) {
        const path = `exercises.${i}.sets.${j}`;
        if (seenSets.has(set.clientSetId))
          issues.push({ path: `${path}.clientSetId`, message: 'is duplicated' });
        seenSets.add(set.clientSetId);
        const needs =
          ex.trackingType === 'weight_reps' || ex.trackingType === 'reps'
            ? set.reps !== undefined
            : set.durationSec !== undefined || set.distanceM !== undefined;
        if (!needs) {
          issues.push({
            path,
            message: ex.trackingType.includes('time')
              ? 'needs durationSec or distanceM'
              : 'needs reps',
          });
        }
      }
    }
    return issues;
  }

  /** The local date of a session: the device's, unless it is more than a day off. */
  private static localDateFor(input: SessionInput, timezone: string): string {
    const server = localDateIn(timezone, input.startedAt);
    if (input.localDate && Math.abs(dayNumber(input.localDate) - dayNumber(server)) <= 1) {
      return input.localDate;
    }
    return server;
  }

  /** Batch upsert of offline sessions. Idempotent per clientId; later device edits win. */
  async sync(userId: string, inputs: readonly SessionInput[], locale: Locale) {
    const uid = new Types.ObjectId(userId);
    const timezone = await this.deps.context.timezoneOf(userId);
    const infoMap = await this.deps.library.infoMap();
    const results: SyncResult[] = [];
    const touchedExercises = new Set<string>();
    const touchedSessions = new Map<string, string>(); // session id → clientId

    for (const input of inputs) {
      const issues = await this.check(input);
      if (issues.length) {
        results.push({
          clientId: input.clientId,
          status: 'rejected',
          id: null,
          totals: null,
          errors: issues,
        });
        continue;
      }
      const payloadHash = WorkoutSessionService.hash(input);
      const existing = await this.deps.model
        .findOne({ userId: uid, clientId: input.clientId })
        .lean<WorkoutSessionDoc>();
      if (existing?.payloadHash === payloadHash) {
        results.push(okResult(input.clientId, 'unchanged', existing));
        continue;
      }
      if (existing && existing.clientUpdatedAt.getTime() > input.clientUpdatedAt.getTime()) {
        results.push(okResult(input.clientId, 'stale', existing));
        continue;
      }
      let planId: Types.ObjectId | undefined;
      if (input.planId && Types.ObjectId.isValid(input.planId)) {
        const owned = await this.deps.plans.exists({
          _id: new Types.ObjectId(input.planId),
          userId: uid,
        });
        if (owned) planId = new Types.ObjectId(input.planId);
      }
      const exercises = input.exercises.map((e, i) => ({
        exerciseId: new Types.ObjectId(e.exerciseId),
        order: i + 1,
        ...(e.itemId ? { itemId: e.itemId } : {}),
        ...(e.notes ? { notes: e.notes } : {}),
        sets: e.sets.map((s) => stripUndefined({ ...s })),
      }));
      const totals = sessionTotals(
        input.exercises.map((e) => ({ exerciseId: e.exerciseId, sets: e.sets })),
        infoMap,
        input.startedAt,
        input.endedAt,
      );
      const doc = stripUndefined({
        userId: uid,
        clientId: input.clientId,
        planId,
        dayIndex: input.dayIndex,
        localDate: WorkoutSessionService.localDateFor(input, timezone),
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        status: input.status,
        exercises,
        totals,
        perceivedEffort: input.perceivedEffort,
        mood: input.mood,
        notes: input.notes,
        clientUpdatedAt: input.clientUpdatedAt,
        payloadHash,
        syncedAt: this.now(),
      });
      const saved = await this.deps.model
        .findOneAndReplace({ userId: uid, clientId: input.clientId }, doc, {
          upsert: true,
          returnDocument: 'after',
        })
        .lean<WorkoutSessionDoc>();
      for (const e of existing?.exercises ?? []) touchedExercises.add(e.exerciseId.toHexString());
      for (const e of input.exercises) touchedExercises.add(e.exerciseId);
      touchedSessions.set(saved._id.toHexString(), input.clientId);
      results.push(okResult(input.clientId, existing ? 'updated' : 'created', saved));
    }

    const newRecords = await this.recomputeRecords(
      uid,
      [...touchedExercises],
      touchedSessions,
      locale,
    );
    return { results, newRecords };
  }

  /** Rebuilds the PR timeline of the given exercises; returns records set by `sessions`. */
  private async recomputeRecords(
    uid: Types.ObjectId,
    exerciseIds: readonly string[],
    sessions: ReadonlyMap<string, string>,
    locale: Locale,
  ): Promise<NewRecordView[]> {
    const fresh: NewRecordView[] = [];
    for (const exerciseId of exerciseIds) {
      const ex = await this.deps.library.byId(exerciseId);
      if (!ex) continue;
      const exId = new Types.ObjectId(exerciseId);
      const docs = await this.deps.model
        .find(
          { userId: uid, status: 'completed', 'exercises.exerciseId': exId },
          { exercises: 1, startedAt: 1, endedAt: 1 },
        )
        .lean<Pick<WorkoutSessionDoc, '_id' | 'exercises' | 'startedAt' | 'endedAt'>[]>();
      const timeline = prTimeline(
        docs.map((d) => ({
          sessionId: d._id.toHexString(),
          achievedAt: d.endedAt ?? d.startedAt,
          sets: d.exercises.filter((e) => e.exerciseId.equals(exId)).flatMap((e) => e.sets),
        })),
        ex,
      );
      const before = await this.deps.records
        .find({ userId: uid, exerciseId: exId })
        .lean<PersonalRecordDoc[]>();
      const key = (r: { type: string; value: number; sessionId: string }) =>
        `${r.type}|${r.value}|${r.sessionId}`;
      const known = new Set(before.map((r) => key({ ...r, sessionId: r.sessionId.toHexString() })));
      await this.deps.records.deleteMany({ userId: uid, exerciseId: exId });
      if (timeline.length) {
        await this.deps.records.insertMany(
          timeline.map((e) => ({
            userId: uid,
            exerciseId: exId,
            type: e.type,
            value: e.value,
            unit: e.unit,
            sessionId: new Types.ObjectId(e.sessionId),
            achievedAt: e.achievedAt,
            baseline: e.baseline,
          })),
        );
      }
      for (const e of timeline) {
        const clientId = sessions.get(e.sessionId);
        if (!clientId || e.baseline || known.has(key(e))) continue;
        fresh.push({
          exerciseId,
          exerciseName: this.deps.library.summary(ex, locale).name,
          type: e.type,
          value: e.value,
          unit: e.unit,
          sessionId: e.sessionId,
          clientId,
        });
      }
    }
    return fresh;
  }

  async list(
    userId: string,
    opts: {
      from?: string | undefined;
      to?: string | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (opts.from || opts.to) {
      filter.localDate = {
        ...(opts.from ? { $gte: opts.from } : {}),
        ...(opts.to ? { $lte: opts.to } : {}),
      };
    }
    if (opts.cursor) {
      const { at, id } = decodeCursor(opts.cursor);
      filter.$or = [{ startedAt: { $lt: at } }, { startedAt: at, _id: { $lt: id } }];
    }
    const docs = await this.deps.model
      .find(filter, { exercises: 0 })
      .sort({ startedAt: -1, _id: -1 })
      .limit(opts.limit + 1)
      .lean<Omit<WorkoutSessionDoc, 'exercises'>[]>();
    const page = docs.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      items: page.map((d) => sessionSummary(d)),
      nextCursor:
        docs.length > opts.limit && last
          ? Buffer.from(`${last.startedAt.getTime()}.${last._id.toHexString()}`).toString(
              'base64url',
            )
          : null,
    };
  }

  private async load(userId: string, id: string): Promise<WorkoutSessionDoc> {
    if (!Types.ObjectId.isValid(id)) throw errors.notFound('Workout session not found.');
    const doc = await this.deps.model
      .findOne({ _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) })
      .lean<WorkoutSessionDoc>();
    if (!doc) throw errors.notFound('Workout session not found.');
    return doc;
  }

  async get(userId: string, id: string, locale: Locale) {
    const doc = await this.load(userId, id);
    return {
      ...sessionSummary(doc),
      exercises: await Promise.all(
        doc.exercises.map(async (e) => {
          const ex = await this.deps.library.byId(e.exerciseId.toHexString());
          return {
            exerciseId: e.exerciseId.toHexString(),
            exercise: ex ? this.deps.library.summary(ex, locale) : null,
            itemId: e.itemId ?? null,
            order: e.order,
            notes: e.notes ?? null,
            sets: e.sets.map(setView),
          };
        }),
      ),
      perceivedEffort: doc.perceivedEffort ?? null,
      mood: doc.mood ?? null,
      notes: doc.notes ?? null,
    };
  }

  async remove(userId: string, id: string, locale: Locale): Promise<void> {
    const doc = await this.load(userId, id);
    await this.deps.model.deleteOne({ _id: doc._id, userId: doc.userId });
    await this.recomputeRecords(
      doc.userId,
      doc.exercises.map((e) => e.exerciseId.toHexString()),
      new Map(),
      locale,
    );
  }

  /** Completed performances of one exercise, newest first. */
  async performances(userId: string, exerciseId: string, limit: number) {
    const exId = new Types.ObjectId(exerciseId);
    const docs = await this.deps.model
      .find(
        { userId: new Types.ObjectId(userId), status: 'completed', 'exercises.exerciseId': exId },
        { exercises: 1, localDate: 1, startedAt: 1 },
      )
      .sort({ startedAt: -1, _id: -1 })
      .limit(limit)
      .lean<Pick<WorkoutSessionDoc, '_id' | 'exercises' | 'localDate' | 'startedAt'>[]>();
    return docs.map((d) => ({
      sessionId: d._id.toHexString(),
      date: d.localDate,
      sets: d.exercises
        .filter((e) => e.exerciseId.equals(exId))
        .flatMap((e) => e.sets)
        .map(setView),
    }));
  }

  async exerciseHistory(userId: string, idOrSlug: string, limit: number, locale: Locale) {
    const ex = await this.deps.library.require(idOrSlug);
    const id = ex._id.toHexString();
    const performances = await this.performances(userId, id, limit);
    return {
      exercise: this.deps.library.summary(ex, locale),
      entries: performances.map((p) => {
        const working = p.sets.filter(isWorkingSet);
        const estimates = working
          .map((s) => (s.weightKg !== null && s.reps !== null ? e1rm(s.weightKg, s.reps) : null))
          .filter((v): v is number => v !== null);
        return {
          ...p,
          workingSets: working.length,
          volumeKg:
            Math.round(
              working.reduce((sum, s) => sum + (s.weightKg ?? 0) * (s.reps ?? 0), 0) * 10,
            ) / 10,
          bestE1rmKg: estimates.length ? Math.max(...estimates) : null,
          maxWeightKg: working.some((s) => s.weightKg !== null)
            ? Math.max(...working.map((s) => s.weightKg ?? 0))
            : null,
        };
      }),
      records: (await this.currentRecords(userId, id)).map(recordView),
    };
  }

  private async currentRecords(userId: string, exerciseId?: string): Promise<PersonalRecordDoc[]> {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (exerciseId) filter.exerciseId = new Types.ObjectId(exerciseId);
    const rows = await this.deps.records
      .find(filter)
      .sort({ achievedAt: -1, _id: -1 })
      .lean<PersonalRecordDoc[]>();
    // The newest row per (exercise, type) is the current best (rows only exist for new bests).
    const best = new Map<string, PersonalRecordDoc>();
    for (const r of rows) {
      const key = `${r.exerciseId.toHexString()}|${r.type}`;
      if (!best.has(key)) best.set(key, r);
    }
    return [...best.values()];
  }

  async personalRecords(userId: string, locale: Locale) {
    const records = await this.currentRecords(userId);
    const grouped = new Map<string, PersonalRecordDoc[]>();
    for (const r of records) {
      const id = r.exerciseId.toHexString();
      grouped.set(id, [...(grouped.get(id) ?? []), r]);
    }
    const items = [];
    for (const [id, rows] of grouped) {
      const ex = await this.deps.library.byId(id);
      if (!ex) continue;
      const latest = Math.max(...rows.map((r) => r.achievedAt.getTime()));
      items.push({
        exercise: this.deps.library.summary(ex, locale),
        records: rows.sort((a, b) => a.type.localeCompare(b.type)).map(recordView),
        latestAt: new Date(latest),
      });
    }
    items.sort(
      (a, b) =>
        b.latestAt.getTime() - a.latestAt.getTime() ||
        a.exercise.slug.localeCompare(b.exercise.slug),
    );
    return { items };
  }

  /** Weekly hard sets per muscle (Monday-start weeks in the user's time zone). */
  async weeklyVolume(userId: string, weeks: number) {
    const ctx = await this.deps.context.maybeForUser(userId);
    const timezone = ctx?.timezone ?? (await this.deps.context.timezoneOf(userId));
    const today = localDateIn(timezone, this.now());
    const thisMonday = addDays(today, -((weekdayOf(today) + 6) % 7));
    const firstMonday = addDays(thisMonday, -7 * (weeks - 1));
    const docs = await this.deps.model
      .find(
        {
          userId: new Types.ObjectId(userId),
          status: 'completed',
          localDate: { $gte: firstMonday, $lte: today },
        },
        { localDate: 1, totals: 1 },
      )
      .lean<Pick<WorkoutSessionDoc, 'localDate' | 'totals'>[]>();
    const out: {
      weekStart: string;
      sessions: number;
      setCount: number;
      volumeKg: number;
      muscleSets: Partial<Record<Muscle, number>>;
    }[] = Array.from({ length: weeks }, (_, i) => ({
      weekStart: addDays(firstMonday, 7 * i),
      sessions: 0,
      setCount: 0,
      volumeKg: 0,
      muscleSets: {},
    }));
    for (const d of docs) {
      const index = Math.floor((dayNumber(d.localDate) - dayNumber(firstMonday)) / 7);
      const week = out[index];
      if (!week) continue;
      week.sessions += 1;
      week.setCount += d.totals.setCount;
      week.volumeKg = Math.round((week.volumeKg + d.totals.volumeKg) * 10) / 10;
      for (const [m, n] of Object.entries(d.totals.muscleSets) as [Muscle, number][]) {
        week.muscleSets[m] = Math.round(((week.muscleSets[m] ?? 0) + n) * 10) / 10;
      }
    }
    return {
      target: ctx ? ctx.builder.hardSetsPerMuscle : null,
      weeks: out,
    };
  }

  /** Account deletion. */
  async deleteForUser(userId: string): Promise<void> {
    const uid = new Types.ObjectId(userId);
    await this.deps.model.deleteMany({ userId: uid });
    await this.deps.records.deleteMany({ userId: uid });
  }
}

function okResult(clientId: string, status: SyncStatus, doc: WorkoutSessionDoc): SyncResult {
  return { clientId, status, id: doc._id.toHexString(), totals: doc.totals, errors: [] };
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

const setView = (s: WorkoutSessionDoc['exercises'][number]['sets'][number]) => ({
  clientSetId: s.clientSetId,
  setType: s.setType,
  weightKg: s.weightKg ?? null,
  reps: s.reps ?? null,
  durationSec: s.durationSec ?? null,
  distanceM: s.distanceM ?? null,
  rpe: s.rpe ?? null,
  completedAt: s.completedAt ?? null,
});

const recordView = (r: PersonalRecordDoc) => ({
  type: r.type,
  value: r.value,
  unit: r.unit,
  achievedAt: r.achievedAt,
  sessionId: r.sessionId.toHexString(),
});

function sessionSummary(d: Omit<WorkoutSessionDoc, 'exercises'> & { exercises?: unknown[] }) {
  return {
    id: d._id.toHexString(),
    clientId: d.clientId,
    planId: d.planId?.toHexString() ?? null,
    dayIndex: d.dayIndex ?? null,
    localDate: d.localDate,
    startedAt: d.startedAt,
    endedAt: d.endedAt ?? null,
    status: d.status,
    totals: d.totals,
    syncedAt: d.syncedAt,
  };
}

function decodeCursor(cursor: string): { at: Date; id: Types.ObjectId } {
  const [ms, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
  const at = new Date(Number(ms));
  if (!id || !Types.ObjectId.isValid(id) || Number.isNaN(at.getTime())) {
    throw errors.validation([{ path: 'query.cursor', message: 'invalid cursor' }]);
  }
  return { at, id: new Types.ObjectId(id) };
}
