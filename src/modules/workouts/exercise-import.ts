import { z } from 'zod';
import {
  CONTRAINDICATION_TAGS,
  EXERCISE_EQUIPMENT,
  EXERCISE_LOCATIONS,
  GYM_ONLY_EQUIPMENT,
  IMPACT_LEVELS,
  MECHANICS,
  MOVEMENT_PATTERNS,
  MUSCLES,
  TRACKING_TYPES,
} from '../../engine/workout/vocab.js';
import type { ExerciseModel } from './exercise.model.js';

const Text = z
  .object({ en: z.string().min(1).max(400), hi: z.string().min(1).max(400).optional() })
  .strict();
const Slug = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  .max(80);

export const ExerciseContentSchema = z
  .object({
    slug: Slug,
    name: Text,
    aliases: z.array(z.string().min(1).max(60)).max(20).default([]),
    primaryMuscles: z.array(z.enum(MUSCLES)).min(1).max(4),
    secondaryMuscles: z.array(z.enum(MUSCLES)).max(6).default([]),
    movementPattern: z.enum(MOVEMENT_PATTERNS),
    equipment: z.array(z.enum(EXERCISE_EQUIPMENT)).max(5),
    location: z.array(z.enum(EXERCISE_LOCATIONS)).min(1),
    difficulty: z.number().int().min(1).max(5),
    impact: z.enum(IMPACT_LEVELS),
    mechanics: z.enum(MECHANICS),
    unilateral: z.boolean(),
    trackingType: z.enum(TRACKING_TYPES),
    contraindicationTags: z.array(z.enum(CONTRAINDICATION_TAGS)).default([]),
    instructions: z.array(Text).min(1).max(8),
    cues: z.array(Text).max(5).default([]),
    commonMistakes: z.array(Text).max(5).default([]),
    regressions: z.array(Slug).default([]),
    progressions: z.array(Slug).default([]),
    alternatives: z.array(Slug).default([]),
    media: z
      .object({
        thumbnailUrl: z.url().optional(),
        imageUrls: z.array(z.url()).default([]),
        videoUrl: z.url().optional(),
        license: z.string().min(1).max(120),
      })
      .optional(),
  })
  .strict()
  .refine((e) => !(e.impact === 'high' && !e.contraindicationTags.includes('no_high_impact')), {
    error: 'high-impact exercises must carry no_high_impact',
    path: ['contraindicationTags'],
  })
  .refine(
    (e) =>
      !(e.location.includes('home') && e.equipment.some((q) => GYM_ONLY_EQUIPMENT.includes(q))),
    { error: 'home exercises cannot need gym-only equipment', path: ['location'] },
  );

export const ExerciseFileSchema = z
  .object({ version: z.literal(1), exercises: z.array(ExerciseContentSchema).min(1).max(5000) })
  .strict();

export type ExerciseContent = z.output<typeof ExerciseContentSchema>;

export interface ImportReport {
  created: number;
  updated: number;
  unchanged: number;
  retired: number;
}

/** Checks a content file; returns human-readable problems (empty when importable). */
export function checkExerciseFile(raw: unknown): {
  problems: string[];
  exercises: ExerciseContent[];
} {
  const parsed = ExerciseFileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.slice(0, 50).map((i) => `${i.path.join('.')}: ${i.message}`),
      exercises: [],
    };
  }
  const problems: string[] = [];
  const slugs = new Set<string>();
  for (const e of parsed.data.exercises) {
    if (slugs.has(e.slug)) problems.push(`${e.slug}: duplicate slug`);
    slugs.add(e.slug);
  }
  for (const e of parsed.data.exercises) {
    for (const rel of ['regressions', 'progressions', 'alternatives'] as const) {
      for (const slug of e[rel]) {
        if (!slugs.has(slug)) problems.push(`${e.slug}.${rel}: unknown slug ${slug}`);
        if (slug === e.slug) problems.push(`${e.slug}.${rel}: refers to itself`);
      }
    }
  }
  return { problems, exercises: parsed.data.exercises };
}

/**
 * Upserts exercises by slug and publishes them. With `retireMissing`, published exercises
 * absent from the file are soft-deleted (plans and history keep their ids).
 */
export async function importExercises(
  model: ExerciseModel,
  raw: unknown,
  opts: { reviewedBy?: string; retireMissing?: boolean } = {},
): Promise<ImportReport> {
  const { problems, exercises } = checkExerciseFile(raw);
  if (problems.length) throw new Error(`Exercise file is invalid:\n${problems.join('\n')}`);
  const report: ImportReport = { created: 0, updated: 0, unchanged: 0, retired: 0 };

  for (const e of exercises) {
    const { regressions: _r, progressions: _p, alternatives: _a, media, ...fields } = e;
    const res = await model.updateOne(
      { slug: e.slug },
      {
        $set: {
          ...fields,
          media: media ?? { imageUrls: [], license: 'none' },
          status: 'published',
          ...(opts.reviewedBy ? { reviewedBy: opts.reviewedBy } : {}),
        },
        $unset: { deletedAt: 1 },
        $setOnInsert: {
          schemaVersion: 1,
          regressionIds: [],
          progressionIds: [],
          alternativeIds: [],
        },
      },
      { upsert: true },
    );
    if (res.upsertedCount) report.created += 1;
    else if (res.modifiedCount) report.updated += 1;
    else report.unchanged += 1;
  }

  // Second pass: relations by id, now that every slug exists.
  const docs = await model
    .find({ slug: { $in: exercises.map((e) => e.slug) } }, { slug: 1 })
    .lean();
  const idOf = new Map(docs.map((d) => [d.slug, d._id]));
  const ids = (slugs: readonly string[]) =>
    slugs.map((s) => idOf.get(s)).filter((id): id is NonNullable<typeof id> => id !== undefined);
  await model.bulkWrite(
    exercises.map((e) => ({
      updateOne: {
        filter: { slug: e.slug },
        update: {
          $set: {
            regressionIds: ids(e.regressions),
            progressionIds: ids(e.progressions),
            alternativeIds: ids(e.alternatives),
          },
        },
      },
    })),
  );

  if (opts.retireMissing) {
    const res = await model.updateMany(
      { slug: { $nin: exercises.map((e) => e.slug) }, deletedAt: { $exists: false } },
      { $set: { deletedAt: new Date(), status: 'draft' } },
    );
    report.retired = res.modifiedCount;
  }
  return report;
}
