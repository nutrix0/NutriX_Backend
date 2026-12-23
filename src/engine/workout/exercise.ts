import type { IntensityCap } from '../targets.js';
import type { ConstraintTag, Experience } from '../vocab.js';
import {
  EXERCISE_EQUIPMENT,
  GYM_ONLY_EQUIPMENT,
  type ContraindicationTag,
  type Equipment,
  type ExerciseEquipment,
  type ExerciseLocation,
  type Impact,
  type Mechanics,
  type MovementPattern,
  type Muscle,
  type TrackingType,
  type WorkoutLocation,
} from './vocab.js';

/** The parts of an exercise the engine reasons about. */
export interface ExerciseInfo {
  id: string;
  slug: string;
  primaryMuscles: readonly Muscle[];
  secondaryMuscles: readonly Muscle[];
  movementPattern: MovementPattern;
  equipment: readonly ExerciseEquipment[];
  location: readonly ExerciseLocation[];
  difficulty: number;
  impact: Impact;
  mechanics: Mechanics;
  unilateral: boolean;
  trackingType: TrackingType;
  contraindicationTags: readonly ContraindicationTag[];
  alternativeIds?: readonly string[] | undefined;
  progressionIds?: readonly string[] | undefined;
  regressionIds?: readonly string[] | undefined;
}

/** What the user has and what screening allows. */
export interface ExerciseFilterContext {
  location: WorkoutLocation;
  equipment: readonly Equipment[];
  experience: Experience;
  constraintTags: readonly ConstraintTag[];
  intensityCap: IntensityCap;
}

/** Equipment that never limits a choice (a mat or a towel can be improvised). */
const OPTIONAL_EQUIPMENT: readonly ExerciseEquipment[] = ['yoga_mat'];

/** Equipment the user can use. Gym (or gym + home) means everything. */
export function availableEquipment(
  location: WorkoutLocation,
  equipment: readonly Equipment[],
): Set<ExerciseEquipment> {
  if (location !== 'home' || equipment.includes('full_gym')) return new Set(EXERCISE_EQUIPMENT);
  const home = EXERCISE_EQUIPMENT.filter((e) => !GYM_ONLY_EQUIPMENT.includes(e));
  return new Set(home.filter((e) => (equipment as readonly string[]).includes(e)));
}

/** Highest difficulty that suits the experience level without a warning. */
export const MAX_DIFFICULTY: Record<Experience, number> = {
  beginner: 3,
  intermediate: 4,
  advanced: 5,
};

/** Highest impact allowed by the intensity cap. */
const IMPACT_ALLOWED: Record<IntensityCap, readonly Impact[]> = {
  low: ['low'],
  moderate: ['low', 'medium'],
  high: ['low', 'medium', 'high'],
};

export type ExclusionReason =
  | { kind: 'contraindicated'; tags: ContraindicationTag[] }
  | { kind: 'impact'; impact: Impact; cap: IntensityCap }
  | { kind: 'equipment'; missing: ExerciseEquipment[] }
  | { kind: 'location' }
  | { kind: 'difficulty'; difficulty: number; max: number };

/** Safety reasons (always enforced) — contraindication tags and impact vs. intensity cap. */
export function safetyIssues(
  ex: Pick<ExerciseInfo, 'contraindicationTags' | 'impact'>,
  constraintTags: readonly ConstraintTag[],
  intensityCap: IntensityCap,
): ExclusionReason[] {
  const out: ExclusionReason[] = [];
  const tags = ex.contraindicationTags.filter((t) => constraintTags.includes(t));
  if (tags.length) out.push({ kind: 'contraindicated', tags: [...tags].sort() });
  if (!IMPACT_ALLOWED[intensityCap].includes(ex.impact)) {
    out.push({ kind: 'impact', impact: ex.impact, cap: intensityCap });
  }
  return out;
}

/** Practical reasons (equipment, location, difficulty): warnings in a custom plan. */
export function practicalIssues(
  ex: Pick<ExerciseInfo, 'equipment' | 'location' | 'difficulty'>,
  ctx: Pick<ExerciseFilterContext, 'location' | 'equipment' | 'experience'>,
): ExclusionReason[] {
  const out: ExclusionReason[] = [];
  const have = availableEquipment(ctx.location, ctx.equipment);
  const missing = ex.equipment.filter((e) => !have.has(e) && !OPTIONAL_EQUIPMENT.includes(e));
  if (missing.length) out.push({ kind: 'equipment', missing });
  if (ctx.location === 'home' && !ex.location.includes('home')) out.push({ kind: 'location' });
  const max = MAX_DIFFICULTY[ctx.experience];
  if (ex.difficulty > max) out.push({ kind: 'difficulty', difficulty: ex.difficulty, max });
  return out;
}

export function isSafeFor(
  ex: Pick<ExerciseInfo, 'contraindicationTags' | 'impact'>,
  constraintTags: readonly ConstraintTag[],
  intensityCap: IntensityCap,
): boolean {
  return safetyIssues(ex, constraintTags, intensityCap).length === 0;
}

/** Safe, doable with the user's equipment, at the user's location and level. */
export function isEligible(ex: ExerciseInfo, ctx: ExerciseFilterContext): boolean {
  return (
    isSafeFor(ex, ctx.constraintTags, ctx.intensityCap) && practicalIssues(ex, ctx).length === 0
  );
}

/** Similarity of two exercises for swaps: shared pattern and muscles count most. */
export function similarity(a: ExerciseInfo, b: ExerciseInfo): number {
  let score = 0;
  if (a.movementPattern === b.movementPattern) score += 10;
  for (const m of a.primaryMuscles) {
    if (b.primaryMuscles.includes(m)) score += 4;
    else if (b.secondaryMuscles.includes(m)) score += 1;
  }
  if (a.mechanics === b.mechanics) score += 2;
  if (a.trackingType === b.trackingType) score += 2;
  if (a.unilateral === b.unilateral) score += 1;
  if (a.alternativeIds?.includes(b.id) || b.alternativeIds?.includes(a.id)) score += 5;
  score -= Math.abs(a.difficulty - b.difficulty);
  return score;
}

/**
 * Deterministic swap candidates: eligible exercises that train the same pattern or primary
 * muscles, best match first (ties broken by slug).
 */
export function swapCandidates(
  current: ExerciseInfo,
  library: readonly ExerciseInfo[],
  ctx: ExerciseFilterContext,
  limit = 8,
): ExerciseInfo[] {
  return library
    .filter(
      (ex) =>
        ex.id !== current.id &&
        (ex.movementPattern === current.movementPattern ||
          ex.primaryMuscles.some((m) => current.primaryMuscles.includes(m))) &&
        isEligible(ex, ctx),
    )
    .map((ex) => ({ ex, score: similarity(current, ex) }))
    .sort((x, y) => y.score - x.score || x.ex.slug.localeCompare(y.ex.slug))
    .slice(0, limit)
    .map((x) => x.ex);
}
