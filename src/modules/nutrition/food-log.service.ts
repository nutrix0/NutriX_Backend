import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import {
  dayProgress,
  dayTotals,
  entryFor,
  QUICK_ADD_UNCERTAINTY_PCT,
} from '../../engine/nutrition/day.js';
import {
  atwaterKcal,
  NUTRIENT_KEYS,
  roundNutrients,
  ZERO,
  type Nutrients,
} from '../../engine/nutrition/nutrients.js';
import { servingOf } from '../../engine/nutrition/planner.js';
import { MEAL_SLOTS, type FoodLogSource, type MealSlot } from '../../engine/nutrition/vocab.js';
import { addDays, dayNumber, localDateIn } from '../../engine/workout/session.js';
import type { DietContext, DietContextService } from './diet-context.js';
import type {
  FoodLogEntryDoc,
  FoodLogEntryModel,
  LogItemKind,
  WaterEntryDoc,
  WaterEntryModel,
} from './food-log.model.js';
import type { MealPlanDoc, MealPlanModel } from './meal-plan.model.js';
import { SLOT_NAMES } from './nutrition.messages.js';
import {
  FULL_DISPLAY,
  nutrientsView,
  type Display,
  type NutritionLibrary,
} from './nutrition-library.js';

export interface FoodEntryInput {
  clientId: string;
  localDate?: string | undefined;
  slot: MealSlot;
  kind: LogItemKind;
  itemId?: string | undefined;
  servingKey?: string | undefined;
  quantity: number;
  customName?: string | undefined;
  /** Only for `custom` entries (quick add); library items are always recomputed by the server. */
  nutrients?: Partial<Nutrients> | undefined;
  source: FoodLogSource;
  planId?: string | undefined;
  loggedAt: Date;
  deleted?: boolean | undefined;
  clientUpdatedAt: Date;
}

export interface WaterEntryInput {
  clientId: string;
  localDate?: string | undefined;
  ml: number;
  loggedAt: Date;
  deleted?: boolean | undefined;
  clientUpdatedAt: Date;
}

export type EntrySyncStatus = 'created' | 'updated' | 'unchanged' | 'stale' | 'rejected';
type FieldIssue = { path: string; message: string };

/** Entries can be logged up to this far back (late syncs of old offline data). */
const MAX_AGE_DAYS = 730;
/** A device clock may run a little ahead. */
const MAX_FUTURE_MS = 36 * 3_600_000;
export const MAX_QUANTITY = 20;
export const MAX_CUSTOM_KCAL = 3000;
/** Quick-add energy must agree with its macros (Atwater) within this share, or 25 kcal. */
const ATWATER_TOLERANCE = 0.25;
const HISTORY_MAX_DAYS = 92;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const hashOf = (input: object) => {
  const { clientUpdatedAt: _ignored, ...rest } = input as { clientUpdatedAt?: unknown };
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
};

const stripUndefined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** A derived ULID for the n-th item of a "logged as planned" meal (same time part, stable). */
export const derivedClientId = (clientId: string, n: number) =>
  `${clientId.slice(0, 24)}${CROCKFORD[(n >> 5) & 31]}${CROCKFORD[n & 31]}`;

export class FoodLogService {
  constructor(
    private readonly deps: {
      entries: FoodLogEntryModel;
      water: WaterEntryModel;
      plans: MealPlanModel;
      library: NutritionLibrary;
      context: DietContextService;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private timeIssues(loggedAt: Date): FieldIssue[] {
    const now = this.now().getTime();
    const at = loggedAt.getTime();
    if (at > now + MAX_FUTURE_MS) return [{ path: 'loggedAt', message: 'is in the future' }];
    if (at < now - MAX_AGE_DAYS * 86_400_000)
      return [{ path: 'loggedAt', message: `is more than ${MAX_AGE_DAYS} days ago` }];
    return [];
  }

  /** The device's local date, unless it is more than a day from the server's (user's time zone). */
  private static localDateFor(
    input: { localDate?: string | undefined; loggedAt: Date },
    timezone: string,
  ): string {
    const server = localDateIn(timezone, input.loggedAt);
    if (input.localDate && Math.abs(dayNumber(input.localDate) - dayNumber(server)) <= 1)
      return input.localDate;
    return server;
  }

  /** Server-side nutrients for one entry, or field errors. */
  private async resolve(input: FoodEntryInput): Promise<
    | {
        ok: true;
        nutrients: Nutrients;
        uncertaintyPct: number;
        grams?: number;
        servingKey?: string;
        itemId?: Types.ObjectId;
      }
    | { ok: false; issues: FieldIssue[] }
  > {
    const issues: FieldIssue[] = [];
    if (!(input.quantity > 0) || input.quantity > MAX_QUANTITY) {
      issues.push({ path: 'quantity', message: `must be more than 0 and at most ${MAX_QUANTITY}` });
    }
    if (input.kind === 'custom') {
      if (!input.customName?.trim())
        issues.push({ path: 'customName', message: 'is required for a quick add' });
      const n = input.nutrients;
      if (!n || n.kcal === undefined) {
        issues.push({ path: 'nutrients.kcal', message: 'is required for a quick add' });
        return { ok: false, issues };
      }
      const full: Nutrients = { ...ZERO };
      for (const k of NUTRIENT_KEYS) {
        const v = n[k] ?? 0;
        if (!(v >= 0)) issues.push({ path: `nutrients.${k}`, message: 'must not be negative' });
        full[k] = v * input.quantity;
      }
      if (full.kcal > MAX_CUSTOM_KCAL) {
        issues.push({
          path: 'nutrients.kcal',
          message: `is more than ${MAX_CUSTOM_KCAL} kcal for one entry`,
        });
      }
      const macros = (n.proteinG ?? 0) + (n.carbsG ?? 0) + (n.fatG ?? 0);
      if (macros > 0) {
        const expected = atwaterKcal({
          proteinG: n.proteinG ?? 0,
          carbsG: n.carbsG ?? 0,
          fatG: n.fatG ?? 0,
          fibreG: n.fibreG ?? 0,
        });
        if (Math.abs(expected - (n.kcal ?? 0)) > Math.max(25, ATWATER_TOLERANCE * expected)) {
          issues.push({
            path: 'nutrients.kcal',
            message: `doesn't match the protein, carbs and fat (about ${Math.round(expected)} kcal)`,
          });
        }
      }
      if (issues.length) return { ok: false, issues };
      return {
        ok: true,
        nutrients: roundNutrients(full),
        uncertaintyPct: QUICK_ADD_UNCERTAINTY_PCT,
      };
    }
    const item = input.itemId ? await this.deps.library.byId(input.itemId) : undefined;
    if (!item || item.kind !== input.kind) {
      issues.push({ path: 'itemId', message: `unknown ${input.kind}` });
      return { ok: false, issues };
    }
    const serving = servingOf(item, input.servingKey);
    if (!serving) issues.push({ path: 'servingKey', message: `unknown serving for ${item.slug}` });
    if (issues.length || !serving) return { ok: false, issues };
    const grams = Math.round(serving.grams * input.quantity * 10) / 10;
    const logged = entryFor(item, grams);
    return {
      ok: true,
      nutrients: logged.nutrients,
      uncertaintyPct: logged.uncertaintyPct,
      grams,
      servingKey: serving.key,
      itemId: new Types.ObjectId(item.id),
    };
  }

  private async upsertFood(
    uid: Types.ObjectId,
    input: FoodEntryInput,
    timezone: string,
    planIds: Set<string>,
  ) {
    const issues = this.timeIssues(input.loggedAt);
    const existing = await this.deps.entries
      .findOne({ userId: uid, clientId: input.clientId })
      .lean<FoodLogEntryDoc>();
    // A delete of something the server has: only the tombstone matters.
    const tombstoneOnly = input.deleted === true;
    const resolved = tombstoneOnly
      ? ({
          ok: true,
          nutrients: existing?.nutrients ?? { ...ZERO },
          uncertaintyPct: existing?.uncertaintyPct ?? 0,
        } as const)
      : await this.resolve(input);
    if (!resolved.ok) issues.push(...resolved.issues);
    if (issues.length || !resolved.ok) {
      return {
        clientId: input.clientId,
        status: 'rejected' as EntrySyncStatus,
        id: null,
        doc: null,
        errors: issues,
      };
    }
    const payloadHash = hashOf(input);
    if (existing?.payloadHash === payloadHash) {
      return {
        clientId: input.clientId,
        status: 'unchanged' as EntrySyncStatus,
        id: existing._id.toHexString(),
        doc: existing,
        errors: [],
      };
    }
    if (existing && existing.clientUpdatedAt.getTime() > input.clientUpdatedAt.getTime()) {
      return {
        clientId: input.clientId,
        status: 'stale' as EntrySyncStatus,
        id: existing._id.toHexString(),
        doc: existing,
        errors: [],
      };
    }
    const planId =
      input.planId && planIds.has(input.planId) ? new Types.ObjectId(input.planId) : undefined;
    const doc = stripUndefined({
      userId: uid,
      clientId: input.clientId,
      localDate: FoodLogService.localDateFor(input, timezone),
      slot: input.slot,
      kind: input.kind,
      itemId: 'itemId' in resolved ? resolved.itemId : existing?.itemId,
      customName: input.kind === 'custom' ? input.customName?.trim() : undefined,
      servingKey: 'servingKey' in resolved ? resolved.servingKey : existing?.servingKey,
      quantity: input.quantity,
      grams: 'grams' in resolved ? resolved.grams : existing?.grams,
      nutrients: resolved.nutrients,
      uncertaintyPct: resolved.uncertaintyPct,
      source: input.source,
      planId,
      loggedAt: input.loggedAt,
      deleted: input.deleted === true,
      clientUpdatedAt: input.clientUpdatedAt,
      payloadHash,
      schemaVersion: 1,
    });
    const saved = await this.deps.entries
      .findOneAndReplace({ userId: uid, clientId: input.clientId }, doc, {
        upsert: true,
        returnDocument: 'after',
      })
      .lean<FoodLogEntryDoc>();
    return {
      clientId: input.clientId,
      status: (existing ? 'updated' : 'created') as EntrySyncStatus,
      id: saved._id.toHexString(),
      doc: saved,
      errors: [],
    };
  }

  private async upsertWater(uid: Types.ObjectId, input: WaterEntryInput, timezone: string) {
    const issues = this.timeIssues(input.loggedAt);
    if (!(input.ml >= 1 && input.ml <= 5000))
      issues.push({ path: 'ml', message: 'must be between 1 and 5000' });
    if (issues.length)
      return {
        clientId: input.clientId,
        status: 'rejected' as EntrySyncStatus,
        id: null,
        errors: issues,
      };
    const existing = await this.deps.water
      .findOne({ userId: uid, clientId: input.clientId })
      .lean<WaterEntryDoc>();
    if (existing && existing.clientUpdatedAt.getTime() > input.clientUpdatedAt.getTime()) {
      return {
        clientId: input.clientId,
        status: 'stale' as EntrySyncStatus,
        id: existing._id.toHexString(),
        errors: [],
      };
    }
    const localDate = FoodLogService.localDateFor(input, timezone);
    const deleted = input.deleted === true;
    if (
      existing &&
      existing.ml === input.ml &&
      existing.deleted === deleted &&
      existing.localDate === localDate &&
      existing.loggedAt.getTime() === input.loggedAt.getTime()
    ) {
      return {
        clientId: input.clientId,
        status: 'unchanged' as EntrySyncStatus,
        id: existing._id.toHexString(),
        errors: [],
      };
    }
    const saved = await this.deps.water
      .findOneAndReplace(
        { userId: uid, clientId: input.clientId },
        {
          userId: uid,
          clientId: input.clientId,
          localDate,
          ml: input.ml,
          loggedAt: input.loggedAt,
          deleted,
          clientUpdatedAt: input.clientUpdatedAt,
          schemaVersion: 1,
        },
        { upsert: true, returnDocument: 'after' },
      )
      .lean<WaterEntryDoc>();
    return {
      clientId: input.clientId,
      status: (existing ? 'updated' : 'created') as EntrySyncStatus,
      id: saved._id.toHexString(),
      errors: [],
    };
  }

  /** Batch upsert of offline food and water entries. Idempotent per clientId; later device edits win. */
  async sync(
    userId: string,
    batch: { foodEntries: FoodEntryInput[]; waterEntries: WaterEntryInput[] },
    locale: Locale,
  ) {
    const uid = new Types.ObjectId(userId);
    const ctx = await this.deps.context.maybeForUser(userId);
    const timezone = ctx?.timezone ?? (await this.deps.context.timezoneOf(userId));
    const display = ctx?.display ?? FULL_DISPLAY;
    const planIdCandidates = [
      ...new Set(
        batch.foodEntries
          .map((e) => e.planId)
          .filter((id): id is string => !!id && Types.ObjectId.isValid(id)),
      ),
    ];
    const owned = planIdCandidates.length
      ? await this.deps.plans
          .find(
            { _id: { $in: planIdCandidates.map((id) => new Types.ObjectId(id)) }, userId: uid },
            { _id: 1 },
          )
          .lean()
      : [];
    const planIds = new Set(owned.map((p) => p._id.toHexString()));

    const foodResults = [];
    for (const input of batch.foodEntries) {
      const r = await this.upsertFood(uid, input, timezone, planIds);
      foodResults.push({
        clientId: r.clientId,
        status: r.status,
        id: r.id,
        entry: r.doc ? await this.entryView(r.doc, locale, display) : null,
        errors: r.errors,
      });
    }
    const waterResults = [];
    for (const input of batch.waterEntries)
      waterResults.push(await this.upsertWater(uid, input, timezone));
    return { foodResults, waterResults };
  }

  async entryView(e: FoodLogEntryDoc, locale: Locale, display: Display) {
    const item = e.itemId ? await this.deps.library.byId(e.itemId.toHexString()) : undefined;
    const serving = item && e.servingKey ? servingOf(item, e.servingKey) : undefined;
    return {
      id: e._id.toHexString(),
      clientId: e.clientId,
      localDate: e.localDate,
      slot: e.slot,
      kind: e.kind,
      itemId: e.itemId?.toHexString() ?? null,
      slug: item?.slug ?? null,
      name: item ? localize(item.name, locale) : (e.customName ?? null),
      servingKey: e.servingKey ?? null,
      servingLabel: serving ? localize(serving.label, locale) : null,
      quantity: e.quantity,
      grams: e.grams ?? null,
      nutrients: nutrientsView(e.nutrients, display),
      uncertaintyPct: e.uncertaintyPct,
      source: e.source,
      planId: e.planId?.toHexString() ?? null,
      loggedAt: e.loggedAt,
      deleted: e.deleted,
      updatedAt: e.updatedAt,
    };
  }

  private todayFor(ctx: DietContext) {
    return localDateIn(ctx.timezone, this.now());
  }

  /** One day: entries by meal, totals ± uncertainty, progress vs targets, water, and the planned meals. */
  async day(userId: string, date: string | undefined, locale: Locale) {
    const ctx = await this.deps.context.forUser(userId);
    const uid = new Types.ObjectId(userId);
    const localDate = date ?? this.todayFor(ctx);
    const show = ctx.display.showCalorieNumbers;
    const [entries, water, plan] = await Promise.all([
      this.deps.entries
        .find({ userId: uid, localDate, deleted: false })
        .sort({ loggedAt: 1, _id: 1 })
        .lean<FoodLogEntryDoc[]>(),
      this.deps.water
        .find({ userId: uid, localDate, deleted: false })
        .sort({ loggedAt: 1 })
        .lean<WaterEntryDoc[]>(),
      this.deps.plans
        .findOne({ userId: uid, 'days.localDate': localDate })
        .sort({ status: 1, createdAt: -1 })
        .lean<MealPlanDoc>(),
    ]);
    const totals = dayTotals(entries);
    const progress = dayProgress(totals.totals, ctx.targets);
    const views = await Promise.all(entries.map((e) => this.entryView(e, locale, ctx.display)));
    const library = await this.deps.library.map();
    const planDay = plan?.days.find((d) => d.localDate === localDate);
    const waterMl = water.reduce((s, w) => s + w.ml, 0);
    return {
      localDate,
      display: ctx.display,
      totals: nutrientsView(totals.totals, ctx.display),
      uncertaintyPct: totals.uncertaintyPct,
      kcalRange: show ? totals.kcalRange : null,
      progress: { ...progress, kcal: show ? progress.kcal : null },
      meals: MEAL_SLOTS.filter(
        (slot) => views.some((v) => v.slot === slot) || planDay?.meals.some((m) => m.slot === slot),
      ).map((slot) => {
        const mine = views.filter((v) => v.slot === slot);
        const slotTotals = dayTotals(entries.filter((e) => e.slot === slot)).totals;
        return {
          slot,
          name: localize(SLOT_NAMES[slot], locale),
          entries: mine,
          totals: nutrientsView(slotTotals, ctx.display),
        };
      }),
      water: {
        ml: waterMl,
        targetMl: ctx.display.showWaterTarget ? ctx.targets.waterMl : null,
        entries: water.map((w) => ({
          id: w._id.toHexString(),
          clientId: w.clientId,
          ml: w.ml,
          loggedAt: w.loggedAt,
        })),
      },
      planned:
        plan && planDay
          ? {
              planId: plan._id.toHexString(),
              meals: planDay.meals.map((m) => ({
                slot: m.slot,
                name: localize(SLOT_NAMES[m.slot], locale),
                logged: entries.some(
                  (e) => e.slot === m.slot && e.source === 'plan' && e.planId?.equals(plan._id),
                ),
                totals: nutrientsView(m.totals, ctx.display),
                items: m.items.map((it, index) => {
                  const item = library.get(it.itemId.toHexString());
                  const serving = item ? servingOf(item, it.servingKey) : undefined;
                  return {
                    index,
                    itemId: it.itemId.toHexString(),
                    kind: it.kind,
                    name: item ? localize(item.name, locale) : null,
                    servingKey: it.servingKey,
                    servingLabel: serving ? localize(serving.label, locale) : null,
                    quantity: it.quantity,
                    grams: it.grams,
                    nutrients: nutrientsView(it.nutrients, ctx.display),
                  };
                }),
              })),
            }
          : null,
    };
  }

  /**
   * "Ate as planned": logs every item of a planned meal. Idempotent: the client sends one ULID for
   * the meal, and each item gets a stable id derived from it.
   */
  async logPlannedMeal(
    userId: string,
    input: {
      clientId: string;
      planId?: string | undefined;
      localDate: string;
      slot: MealSlot;
      loggedAt?: Date | undefined;
    },
    locale: Locale,
  ) {
    const uid = new Types.ObjectId(userId);
    const plan = input.planId
      ? Types.ObjectId.isValid(input.planId)
        ? await this.deps.plans
            .findOne({ _id: new Types.ObjectId(input.planId), userId: uid })
            .lean<MealPlanDoc>()
        : null
      : await this.deps.plans
          .findOne({ userId: uid, 'days.localDate': input.localDate })
          .sort({ status: 1, createdAt: -1 })
          .lean<MealPlanDoc>();
    const meal = plan?.days
      .find((d) => d.localDate === input.localDate)
      ?.meals.find((m) => m.slot === input.slot);
    if (!plan || !meal) throw errors.notFound('No planned meal for that date and slot.');
    const loggedAt = input.loggedAt ?? this.now();
    const batch: FoodEntryInput[] = meal.items.map((it, i) => ({
      clientId: derivedClientId(input.clientId, i),
      localDate: input.localDate,
      slot: input.slot,
      kind: it.kind,
      itemId: it.itemId.toHexString(),
      servingKey: it.servingKey,
      quantity: it.quantity,
      source: 'plan',
      planId: plan._id.toHexString(),
      loggedAt,
      clientUpdatedAt: loggedAt,
    }));
    // Replays reuse the stored loggedAt so the payload hash matches.
    const existing = await this.deps.entries
      .find({ userId: uid, clientId: { $in: batch.map((b) => b.clientId) } })
      .lean<FoodLogEntryDoc[]>();
    for (const b of batch) {
      const e = existing.find((x) => x.clientId === b.clientId);
      if (e) {
        b.loggedAt = e.loggedAt;
        b.clientUpdatedAt = e.clientUpdatedAt;
      }
    }
    return this.sync(userId, { foodEntries: batch, waterEntries: [] }, locale);
  }

  /** Items logged most often in the last 60 days (for one-tap logging). */
  async recent(userId: string, locale: Locale, limit = 20) {
    const uid = new Types.ObjectId(userId);
    const ctx = await this.deps.context.maybeForUser(userId);
    const since = new Date(this.now().getTime() - 60 * 86_400_000);
    const rows = await this.deps.entries.aggregate<{
      _id: Types.ObjectId;
      count: number;
      lastAt: Date;
      servingKey: string | null;
      quantity: number;
    }>([
      {
        $match: {
          userId: uid,
          deleted: false,
          itemId: { $exists: true },
          loggedAt: { $gte: since },
        },
      },
      { $sort: { loggedAt: -1 } },
      {
        $group: {
          _id: '$itemId',
          count: { $sum: 1 },
          lastAt: { $first: '$loggedAt' },
          servingKey: { $first: '$servingKey' },
          quantity: { $first: '$quantity' },
        },
      },
      { $sort: { count: -1, lastAt: -1 } },
      { $limit: limit },
    ]);
    const items = [];
    for (const r of rows) {
      const item = await this.deps.library.byId(r._id.toHexString());
      if (!item) continue;
      items.push({
        ...this.deps.library.summary(item, locale, ctx?.display ?? FULL_DISPLAY),
        timesLogged: r.count,
        lastLoggedAt: r.lastAt,
        lastServingKey: r.servingKey ?? null,
        lastQuantity: r.quantity,
      });
    }
    return { items };
  }

  /** Daily totals for a date range (at most 92 days). */
  async history(userId: string, from: string, to: string) {
    if (dayNumber(to) < dayNumber(from))
      throw errors.validation([{ path: 'query.to', message: 'must not be before from' }]);
    if (dayNumber(to) - dayNumber(from) + 1 > HISTORY_MAX_DAYS) {
      throw errors.validation([
        { path: 'query.to', message: `range is limited to ${HISTORY_MAX_DAYS} days` },
      ]);
    }
    const uid = new Types.ObjectId(userId);
    const ctx = await this.deps.context.maybeForUser(userId);
    const display = ctx?.display ?? FULL_DISPLAY;
    const [entries, water] = await Promise.all([
      this.deps.entries
        .find(
          { userId: uid, deleted: false, localDate: { $gte: from, $lte: to } },
          { localDate: 1, nutrients: 1, uncertaintyPct: 1 },
        )
        .lean<Pick<FoodLogEntryDoc, 'localDate' | 'nutrients' | 'uncertaintyPct'>[]>(),
      this.deps.water
        .find(
          { userId: uid, deleted: false, localDate: { $gte: from, $lte: to } },
          { localDate: 1, ml: 1 },
        )
        .lean<Pick<WaterEntryDoc, 'localDate' | 'ml'>[]>(),
    ]);
    const days = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const mine = entries.filter((e) => e.localDate === d);
      const t = dayTotals(mine);
      days.push({
        localDate: d,
        entries: mine.length,
        totals: nutrientsView(t.totals, display),
        uncertaintyPct: t.uncertaintyPct,
        waterMl: water.filter((w) => w.localDate === d).reduce((s, w) => s + w.ml, 0),
      });
    }
    return {
      from,
      to,
      display,
      targets: ctx
        ? {
            kcal: display.showCalorieNumbers ? ctx.targets.kcal : null,
            proteinG: ctx.targets.proteinG,
            waterMl: display.showWaterTarget ? ctx.targets.waterMl : null,
          }
        : null,
      days,
    };
  }

  /** Deletes an entry by id (keeps a tombstone so offline copies sync the delete). */
  async remove(userId: string, entryId: string): Promise<void> {
    if (!Types.ObjectId.isValid(entryId)) throw errors.notFound('Entry not found.');
    const now = this.now();
    const res = await this.deps.entries.updateOne(
      { _id: new Types.ObjectId(entryId), userId: new Types.ObjectId(userId), deleted: false },
      { $set: { deleted: true, clientUpdatedAt: now, payloadHash: `deleted:${now.getTime()}` } },
    );
    if (!res.matchedCount) throw errors.notFound('Entry not found.');
  }

  async removeWater(userId: string, entryId: string): Promise<void> {
    if (!Types.ObjectId.isValid(entryId)) throw errors.notFound('Entry not found.');
    const res = await this.deps.water.updateOne(
      { _id: new Types.ObjectId(entryId), userId: new Types.ObjectId(userId), deleted: false },
      { $set: { deleted: true, clientUpdatedAt: this.now() } },
    );
    if (!res.matchedCount) throw errors.notFound('Entry not found.');
  }

  async deleteForUser(userId: string): Promise<void> {
    const uid = new Types.ObjectId(userId);
    await this.deps.entries.deleteMany({ userId: uid });
    await this.deps.water.deleteMany({ userId: uid });
  }
}
