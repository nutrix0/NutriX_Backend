import { Types } from 'mongoose';
import { errors } from '../../core/http/errors.js';
import { localize, type Locale } from '../../core/http/locale.js';
import {
  practicalIssues,
  safetyIssues,
  swapCandidates,
  type ExclusionReason,
  type ExerciseFilterContext,
  type ExerciseInfo,
} from '../../engine/workout/exercise.js';
import type {
  ExerciseEquipment,
  ExerciseLocation,
  MovementPattern,
  Muscle,
} from '../../engine/workout/vocab.js';
import type { ExerciseDoc, ExerciseModel } from './exercise.model.js';

/** How long the in-memory copy of the published library is reused. */
const CACHE_MS = 60_000;

export interface ExerciseSummaryView {
  id: string;
  slug: string;
  name: string;
  primaryMuscles: Muscle[];
  secondaryMuscles: Muscle[];
  movementPattern: MovementPattern;
  equipment: ExerciseEquipment[];
  location: ExerciseLocation[];
  difficulty: number;
  impact: ExerciseDoc['impact'];
  mechanics: ExerciseDoc['mechanics'];
  unilateral: boolean;
  trackingType: ExerciseDoc['trackingType'];
  thumbnailUrl: string | null;
}

export interface ExerciseFit {
  safeForUser: boolean;
  /** Fits the user's equipment, location and level. */
  fitsSetup: boolean;
  reasons: ExclusionReason[];
}

export interface ExerciseSearch {
  q?: string | undefined;
  muscle?: Muscle | undefined;
  pattern?: MovementPattern | undefined;
  equipment?: ExerciseEquipment | 'none' | undefined;
  location?: ExerciseLocation | undefined;
  maxDifficulty?: number | undefined;
  /** Only exercises that are safe and fit the user's setup. */
  suitableOnly?: boolean | undefined;
  limit: number;
  cursor?: string | undefined;
}

export const toInfo = (doc: ExerciseDoc): ExerciseInfo => ({
  id: doc._id.toHexString(),
  slug: doc.slug,
  primaryMuscles: doc.primaryMuscles,
  secondaryMuscles: doc.secondaryMuscles,
  movementPattern: doc.movementPattern,
  equipment: doc.equipment,
  location: doc.location,
  difficulty: doc.difficulty,
  impact: doc.impact,
  mechanics: doc.mechanics,
  unilateral: doc.unilateral,
  trackingType: doc.trackingType,
  contraindicationTags: doc.contraindicationTags,
  alternativeIds: doc.alternativeIds.map((id) => id.toHexString()),
  progressionIds: doc.progressionIds.map((id) => id.toHexString()),
  regressionIds: doc.regressionIds.map((id) => id.toHexString()),
});

const normalise = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The published exercise library, cached in memory (it is small and read on every plan). */
export class ExerciseLibrary {
  private cache: { at: number; docs: ExerciseDoc[]; byId: Map<string, ExerciseDoc> } | null = null;

  constructor(
    private readonly model: ExerciseModel,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  private async load() {
    if (this.cache && this.now() - this.cache.at < CACHE_MS) return this.cache;
    const docs = await this.model
      .find({ status: 'published', deletedAt: { $exists: false } })
      .sort({ slug: 1 })
      .lean<ExerciseDoc[]>();
    this.cache = { at: this.now(), docs, byId: new Map(docs.map((d) => [d._id.toHexString(), d])) };
    return this.cache;
  }

  async docs(): Promise<ExerciseDoc[]> {
    return (await this.load()).docs;
  }

  async infoMap(): Promise<Map<string, ExerciseInfo>> {
    const { docs } = await this.load();
    return new Map(docs.map((d) => [d._id.toHexString(), toInfo(d)]));
  }

  async infos(): Promise<ExerciseInfo[]> {
    return (await this.load()).docs.map(toInfo);
  }

  async byId(id: string): Promise<ExerciseDoc | undefined> {
    return (await this.load()).byId.get(id);
  }

  /** Looks up by id or slug; 404 if missing or unpublished. */
  async require(idOrSlug: string): Promise<ExerciseDoc> {
    const { docs, byId } = await this.load();
    const doc =
      Types.ObjectId.isValid(idOrSlug) && idOrSlug.length === 24
        ? byId.get(idOrSlug)
        : docs.find((d) => d.slug === idOrSlug);
    if (!doc) throw errors.notFound('Exercise not found.');
    return doc;
  }

  summary(doc: ExerciseDoc, locale: Locale): ExerciseSummaryView {
    return {
      id: doc._id.toHexString(),
      slug: doc.slug,
      name: localize(doc.name, locale),
      primaryMuscles: doc.primaryMuscles,
      secondaryMuscles: doc.secondaryMuscles,
      movementPattern: doc.movementPattern,
      equipment: doc.equipment,
      location: doc.location,
      difficulty: doc.difficulty,
      impact: doc.impact,
      mechanics: doc.mechanics,
      unilateral: doc.unilateral,
      trackingType: doc.trackingType,
      thumbnailUrl: doc.media.thumbnailUrl ?? null,
    };
  }

  fit(doc: ExerciseDoc, ctx: ExerciseFilterContext): ExerciseFit {
    const safety = safetyIssues(doc, ctx.constraintTags, ctx.intensityCap);
    const practical = practicalIssues(doc, ctx);
    return {
      safeForUser: safety.length === 0,
      fitsSetup: practical.length === 0,
      reasons: [...safety, ...practical],
    };
  }

  async detail(doc: ExerciseDoc, locale: Locale) {
    const { byId } = await this.load();
    const related = (ids: Types.ObjectId[]) =>
      ids
        .map((id) => byId.get(id.toHexString()))
        .filter((d): d is ExerciseDoc => !!d)
        .map((d) => this.summary(d, locale));
    return {
      ...this.summary(doc, locale),
      aliases: doc.aliases,
      instructions: doc.instructions.map((t) => localize(t, locale)),
      cues: doc.cues.map((t) => localize(t, locale)),
      commonMistakes: doc.commonMistakes.map((t) => localize(t, locale)),
      media: {
        thumbnailUrl: doc.media.thumbnailUrl ?? null,
        imageUrls: doc.media.imageUrls,
        videoUrl: doc.media.videoUrl ?? null,
        license: doc.media.license,
      },
      regressions: related(doc.regressionIds),
      progressions: related(doc.progressionIds),
      alternatives: related(doc.alternativeIds),
      updatedAt: doc.updatedAt,
    };
  }

  /** Filtered, paged search (offset cursor; the library is small and sorted by name). */
  async search(opts: ExerciseSearch, ctx: ExerciseFilterContext | null, locale: Locale) {
    const docs = await this.docs();
    const q = opts.q ? normalise(opts.q) : '';
    const terms = q ? q.split(' ') : [];
    const matches = docs.filter((d) => {
      if (
        opts.muscle &&
        !d.primaryMuscles.includes(opts.muscle) &&
        !d.secondaryMuscles.includes(opts.muscle)
      )
        return false;
      if (opts.pattern && d.movementPattern !== opts.pattern) return false;
      if (opts.equipment === 'none' && d.equipment.length) return false;
      if (opts.equipment && opts.equipment !== 'none' && !d.equipment.includes(opts.equipment))
        return false;
      if (opts.location && !d.location.includes(opts.location)) return false;
      if (opts.maxDifficulty !== undefined && d.difficulty > opts.maxDifficulty) return false;
      if (terms.length) {
        const hay = normalise(
          [d.name.en, d.name.hi ?? '', d.slug.replace(/-/g, ' '), ...d.aliases].join(' '),
        );
        if (!terms.every((t) => hay.includes(t))) return false;
      }
      if (opts.suitableOnly && ctx) {
        const fit = this.fit(d, ctx);
        if (!fit.safeForUser || !fit.fitsSetup) return false;
      }
      return true;
    });
    const sorted = matches
      .map((d) => ({ d, name: localize(d.name, locale) }))
      .sort((a, b) => a.name.localeCompare(b.name, locale) || a.d.slug.localeCompare(b.d.slug));
    const offset = opts.cursor ? decodeOffset(opts.cursor) : 0;
    const page = sorted.slice(offset, offset + opts.limit);
    return {
      items: page.map(({ d }) => ({
        ...this.summary(d, locale),
        ...(ctx ? this.fit(d, ctx) : {}),
      })),
      total: sorted.length,
      nextCursor: offset + opts.limit < sorted.length ? encodeOffset(offset + opts.limit) : null,
    };
  }

  async alternatives(current: ExerciseDoc, ctx: ExerciseFilterContext, locale: Locale) {
    const infos = await this.infos();
    const picks = swapCandidates(toInfo(current), infos, ctx);
    const { byId } = await this.load();
    return picks
      .map((p) => byId.get(p.id))
      .filter((d): d is ExerciseDoc => !!d)
      .map((d) => this.summary(d, locale));
  }
}

const encodeOffset = (n: number) => Buffer.from(`o${n}`).toString('base64url');
function decodeOffset(cursor: string): number {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const n = Number(raw.slice(1));
  if (!raw.startsWith('o') || !Number.isInteger(n) || n < 0 || n > 100_000) {
    throw errors.validation([{ path: 'query.cursor', message: 'invalid cursor' }]);
  }
  return n;
}
