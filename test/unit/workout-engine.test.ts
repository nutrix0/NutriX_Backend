import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CONSTRAINT_TAGS,
  EXPERIENCE_LEVELS,
  GOALS,
  type ConstraintTag,
} from '../../src/engine/vocab.js';
import {
  buildPlan,
  chooseSplit,
  incrementKg,
  type BuilderInput,
} from '../../src/engine/workout/builder.js';
import {
  availableEquipment,
  isEligible,
  isSafeFor,
  swapCandidates,
  type ExerciseInfo,
} from '../../src/engine/workout/exercise.js';
import {
  dayMinutes,
  prescribedSets,
  RPE_CAP,
  weeklyMuscleSets,
  type PlanBody,
} from '../../src/engine/workout/plan.js';
import { e1rm, roundToStep, suggestNext } from '../../src/engine/workout/progression.js';
import {
  addDays,
  localDateIn,
  planWeek,
  prTimeline,
  sessionTotals,
  weekdayOf,
} from '../../src/engine/workout/session.js';
import {
  PLAN_LIMITS,
  validatePlan,
  type ValidationContext,
} from '../../src/engine/workout/validator.js';
import {
  CONTRAINDICATION_TAGS,
  EQUIPMENT,
  SESSION_MINUTES,
  WORKOUT_LOCATIONS,
  type Equipment,
} from '../../src/engine/workout/vocab.js';
import { checkExerciseFile } from '../../src/modules/workouts/exercise-import.js';

// The real library: the builder must work with the content that ships.
const raw: unknown = JSON.parse(readFileSync('content/exercises.json', 'utf8'));
const { problems, exercises } = checkExerciseFile(raw);
const slugs = new Set(exercises.map((e) => e.slug));
const LIBRARY: ExerciseInfo[] = exercises.map((e) => ({
  id: e.slug,
  slug: e.slug,
  primaryMuscles: e.primaryMuscles,
  secondaryMuscles: e.secondaryMuscles,
  movementPattern: e.movementPattern,
  equipment: e.equipment,
  location: e.location,
  difficulty: e.difficulty,
  impact: e.impact,
  mechanics: e.mechanics,
  unilateral: e.unilateral,
  trackingType: e.trackingType,
  contraindicationTags: e.contraindicationTags,
  alternativeIds: e.alternatives.filter((s) => slugs.has(s)),
  progressionIds: e.progressions,
  regressionIds: e.regressions,
}));
const BY_ID = new Map(LIBRARY.map((e) => [e.id, e]));

const base: BuilderInput = {
  goal: 'general_fitness',
  experience: 'beginner',
  location: 'home',
  equipment: [],
  daysPerWeek: 3,
  sessionMinutes: 30,
  constraintTags: [],
  intensityCap: 'moderate',
  hardSetsPerMuscle: { min: 6, max: 10 },
};

const validationCtx = (input: BuilderInput): ValidationContext => ({
  location: input.location,
  equipment: input.equipment,
  experience: input.experience,
  constraintTags: input.constraintTags,
  intensityCap: input.intensityCap,
  sessionMinutes: input.sessionMinutes,
  daysPerWeek: input.daysPerWeek,
  hardSetsPerMuscle: input.hardSetsPerMuscle,
});

const VOLUME_BY_LEVEL = {
  beginner: { min: 6, max: 10 },
  intermediate: { min: 10, max: 16 },
  advanced: { min: 12, max: 20 },
} as const;

describe('exercise content', () => {
  it('ships a valid library', () => {
    expect(problems).toEqual([]);
    expect(LIBRARY.length).toBeGreaterThanOrEqual(150);
  });

  it('only uses movement-restriction tags that screening can produce', () => {
    for (const tag of CONTRAINDICATION_TAGS) expect(CONSTRAINT_TAGS).toContain(tag);
  });
});

describe('equipment and eligibility', () => {
  it('gives gym users everything and home users only what they own', () => {
    expect(availableEquipment('gym', []).has('machine')).toBe(true);
    expect(availableEquipment('both', []).has('cable')).toBe(true);
    const home = availableEquipment('home', ['dumbbells', 'none']);
    expect([...home]).toEqual(['dumbbells']);
    expect(availableEquipment('home', ['full_gym']).has('machine')).toBe(true);
  });

  it('applies contraindication tags and the intensity cap', () => {
    const jump = LIBRARY.find((e) => e.impact === 'high')!;
    expect(isSafeFor(jump, [], 'high')).toBe(true);
    expect(isSafeFor(jump, [], 'moderate')).toBe(false);
    expect(isSafeFor(jump, ['no_high_impact'], 'high')).toBe(false);
  });

  it('swap candidates are safe, distinct and share a pattern or muscle', () => {
    const squat =
      LIBRARY.find((e) => e.slug === 'goblet-squat') ??
      LIBRARY.find((e) => e.movementPattern === 'squat')!;
    const ctx = { ...base, constraintTags: ['no_deep_loaded_knee_flexion'] as ConstraintTag[] };
    const picks = swapCandidates(squat, LIBRARY, ctx);
    expect(picks.length).toBeGreaterThan(0);
    for (const p of picks) {
      expect(p.id).not.toBe(squat.id);
      expect(isEligible(p, ctx)).toBe(true);
      expect(
        p.movementPattern === squat.movementPattern ||
          p.primaryMuscles.some((m) => squat.primaryMuscles.includes(m)),
      ).toBe(true);
    }
  });
});

describe('split selection', () => {
  it('matches days, level, goal and intensity', () => {
    expect(chooseSplit({ ...base, daysPerWeek: 3 }).focuses).toEqual([
      'full_body_a',
      'full_body_b',
      'full_body_a',
    ]);
    expect(chooseSplit({ ...base, experience: 'intermediate', daysPerWeek: 4 }).split).toBe(
      'upper_lower',
    );
    expect(chooseSplit({ ...base, experience: 'advanced', daysPerWeek: 6 }).focuses).toEqual([
      'push',
      'pull',
      'legs',
      'push',
      'pull',
      'legs',
    ]);
    const beginner5 = chooseSplit({ ...base, daysPerWeek: 5 });
    expect(beginner5.focuses.filter((f) => f.startsWith('full_body'))).toHaveLength(3);
    expect(beginner5.notes).toContain('beginner_extra_days_as_recovery');
    expect(chooseSplit({ ...base, intensityCap: 'low' }).split).toBe('home_circuit');
    expect(chooseSplit({ ...base, goal: 'mobility' }).split).toBe('mobility');
    expect(
      chooseSplit({ ...base, goal: 'endurance', experience: 'intermediate', daysPerWeek: 4 })
        .focuses,
    ).toContain('cardio_core');
  });
});

describe('plan builder: every goal × experience × location × days × minutes', () => {
  const equipmentFor = (location: string): Equipment[] => (location === 'home' ? [] : ['full_gym']);

  it('produces a plan with no validation errors for all 3,528 combinations', () => {
    let checked = 0;
    for (const goal of GOALS) {
      for (const experience of EXPERIENCE_LEVELS) {
        for (const location of WORKOUT_LOCATIONS) {
          for (let daysPerWeek = 1; daysPerWeek <= 7; daysPerWeek++) {
            for (const sessionMinutes of SESSION_MINUTES) {
              const input: BuilderInput = {
                ...base,
                goal,
                experience,
                location,
                equipment: equipmentFor(location),
                daysPerWeek,
                sessionMinutes,
                intensityCap: experience === 'beginner' ? 'moderate' : 'high',
                hardSetsPerMuscle: VOLUME_BY_LEVEL[experience],
              };
              const { plan } = buildPlan(input, LIBRARY);
              const v = validatePlan(plan, BY_ID, validationCtx(input));
              expect(
                v.errors,
                `${goal}/${experience}/${location}/${daysPerWeek}d/${sessionMinutes}m`,
              ).toEqual([]);
              expect(plan.days).toHaveLength(daysPerWeek);
              expect(plan.schedule).toHaveLength(daysPerWeek);
              for (const day of plan.days) {
                expect(day.items.length).toBeGreaterThanOrEqual(2);
                expect(day.estimatedMinutes).toBeLessThanOrEqual(Math.ceil(sessionMinutes * 1.25));
              }
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBe(8 * 3 * 3 * 7 * 7);
  });

  it('never picks an unsafe exercise or exceeds the RPE cap, whatever the screening says', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          goal: fc.constantFrom(...GOALS),
          experience: fc.constantFrom(...EXPERIENCE_LEVELS),
          location: fc.constantFrom(...WORKOUT_LOCATIONS),
          equipment: fc.uniqueArray(fc.constantFrom(...EQUIPMENT), { maxLength: 6 }),
          daysPerWeek: fc.integer({ min: 1, max: 7 }),
          sessionMinutes: fc.constantFrom(...SESSION_MINUTES),
          constraintTags: fc.uniqueArray(fc.constantFrom(...CONSTRAINT_TAGS), { maxLength: 8 }),
          intensityCap: fc.constantFrom('low' as const, 'moderate' as const, 'high' as const),
        }),
        (r) => {
          const input: BuilderInput = {
            ...base,
            ...r,
            hardSetsPerMuscle: VOLUME_BY_LEVEL[r.experience],
          };
          const { plan } = buildPlan(input, LIBRARY);
          const v = validatePlan(plan, BY_ID, validationCtx(input));
          // Safety errors must never occur; an empty day is only possible if nothing at all is safe.
          const safety = v.errors.filter((e) =>
            [
              'exercise_contraindicated',
              'impact_above_cap',
              'rpe_above_cap',
              'volume_above_safe_max',
            ].includes(e.code),
          );
          expect(safety).toEqual([]);
          for (const day of plan.days) {
            for (const item of day.items) {
              const ex = BY_ID.get(item.exerciseId)!;
              expect(isEligible(ex, input)).toBe(true);
              if (item.targetRpe !== undefined)
                expect(item.targetRpe).toBeLessThanOrEqual(RPE_CAP[r.intensityCap]);
            }
          }
          for (const sets of Object.values(weeklyMuscleSets(plan, BY_ID))) {
            expect(sets).toBeLessThanOrEqual(PLAN_LIMITS.maxWeeklySetsPerMuscle);
          }
        },
      ),
      { numRuns: 1500 },
    );
  });

  it('is deterministic', () => {
    const input = {
      ...base,
      goal: 'muscle_gain' as const,
      experience: 'intermediate' as const,
      location: 'gym' as const,
      daysPerWeek: 4,
    };
    expect(buildPlan(input, LIBRARY)).toEqual(buildPlan(input, LIBRARY));
    // Library order must not matter either.
    expect(buildPlan(input, [...LIBRARY].reverse()).plan).toEqual(buildPlan(input, LIBRARY).plan);
  });

  it('uses preferred days and keeps weekly volume within the target where time allows', () => {
    const input: BuilderInput = {
      ...base,
      goal: 'muscle_gain',
      experience: 'intermediate',
      location: 'gym',
      equipment: ['full_gym'],
      daysPerWeek: 4,
      sessionMinutes: 60,
      preferredDays: [2, 1, 4, 6],
      hardSetsPerMuscle: { min: 10, max: 16 },
    };
    const { plan } = buildPlan(input, LIBRARY);
    expect(plan.schedule.map((s) => s.weekday)).toEqual([1, 2, 4, 6]);
    const volume = weeklyMuscleSets(plan, BY_ID);
    for (const m of ['chest', 'quads'] as const) {
      expect(volume[m]).toBeGreaterThanOrEqual(input.hardSetsPerMuscle.min);
      expect(volume[m]).toBeLessThanOrEqual(input.hardSetsPerMuscle.max);
    }
  });

  it('builds a gentle programme for low intensity and skips knee-loading work after a knee injury', () => {
    const input: BuilderInput = {
      ...base,
      location: 'home',
      equipment: [],
      intensityCap: 'low',
      constraintTags: [
        'intensity_low_only',
        'no_deep_loaded_knee_flexion',
        'no_jumping',
        'no_high_impact',
        'no_ankle_loading',
      ],
    };
    const { plan, notes } = buildPlan(input, LIBRARY);
    expect(plan.split).toBe('home_circuit');
    expect(notes).toContain('low_intensity_programme');
    for (const day of plan.days) {
      for (const item of day.items) {
        const ex = BY_ID.get(item.exerciseId)!;
        expect(ex.impact).toBe('low');
        expect(ex.contraindicationTags).not.toContain('no_deep_loaded_knee_flexion');
        expect(item.targetRpe ?? 0).toBeLessThanOrEqual(6);
      }
    }
  });
});

describe('validator', () => {
  const input: BuilderInput = {
    ...base,
    location: 'gym',
    equipment: ['full_gym'],
    experience: 'intermediate',
  };
  const ctx = validationCtx(input);
  const benchLike = LIBRARY.find(
    (e) => e.contraindicationTags.includes('no_wrist_loading') && e.trackingType === 'reps',
  )!;
  const plank = LIBRARY.find((e) => e.trackingType === 'time')!;

  const planWith = (
    items: ({ exerciseId: string } & Record<string, unknown>)[],
    schedule = [{ weekday: 1, dayIndex: 0 }],
  ): Pick<PlanBody, 'schedule' | 'days'> => ({
    schedule,
    days: [
      {
        dayIndex: 0,
        title: { en: 'Day' },
        focus: 'custom' as const,
        focusMuscles: [],
        estimatedMinutes: 0,
        items: items.map((it, i) => ({
          itemId: `i${i}`,
          order: i + 1,
          restSec: 60,
          sets: 3,
          progression: { scheme: 'none' as const },
          ...it,
        })),
      },
    ],
  });

  it('refuses contraindicated exercises, excessive RPE and missing targets', () => {
    const v = validatePlan(
      planWith([
        { exerciseId: benchLike.id, repRange: [8, 12], targetRpe: 10 },
        { exerciseId: plank.id, repRange: [8, 12] },
        { exerciseId: 'nope', repRange: [8, 12] },
      ]),
      BY_ID,
      { ...ctx, constraintTags: ['no_wrist_loading'], intensityCap: 'moderate' },
    );
    expect(v.valid).toBe(false);
    expect(v.errors.map((e) => e.code).sort()).toEqual(
      ['exercise_contraindicated', 'exercise_unknown', 'rpe_above_cap', 'target_missing'].sort(),
    );
  });

  it('checks the schedule and refuses unsafe weekly volume', () => {
    const v = validatePlan(
      planWith(
        [{ exerciseId: benchLike.id, repRange: [12, 8], sets: 10 }],
        [
          { weekday: 1, dayIndex: 0 },
          { weekday: 1, dayIndex: 3 },
          { weekday: 2, dayIndex: 0 },
          { weekday: 3, dayIndex: 0 },
          { weekday: 4, dayIndex: 0 },
          { weekday: 5, dayIndex: 0 },
        ],
      ),
      BY_ID,
      ctx,
    );
    const codes = v.errors.map((e) => e.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'schedule_duplicate_weekday',
        'schedule_unknown_day',
        'rep_range_invalid',
        'volume_above_safe_max',
      ]),
    );
    expect(v.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(['same_muscles_consecutive_days', 'schedule_differs_from_profile']),
    );
  });

  it('warns about equipment the user lacks and gym-only exercises at home', () => {
    const machine = LIBRARY.find((e) => e.equipment.includes('machine'))!;
    const v = validatePlan(planWith([{ exerciseId: machine.id, repRange: [8, 12] }]), BY_ID, {
      ...ctx,
      location: 'home',
      equipment: [],
    });
    expect(v.valid).toBe(true);
    expect(v.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(['equipment_missing', 'location_mismatch']),
    );
  });
});

describe('time estimates', () => {
  it('counts warm-up, work, rest and transitions', () => {
    const ex = { unilateral: false };
    const lib = new Map([['a', ex]]);
    // 5 warm-up + 3 × (10 reps × 3 s + 10 s) + 2 × 60 s rest + 60 s transition = 5 + 300 s → 10 min
    expect(dayMinutes([{ exerciseId: 'a', sets: 3, restSec: 60, repRange: [10, 10] }], lib)).toBe(
      10,
    );
    expect(prescribedSets(3, 1)).toBe(2);
    expect(prescribedSets(1, 1)).toBe(1);
    expect(prescribedSets(4, 2)).toBe(4);
  });
});

describe('progression', () => {
  const item = {
    sets: 3,
    repRange: [8, 12] as [number, number],
    targetRpe: 8,
    progression: { scheme: 'double_progression' as const, incrementKg: 2.5 },
  };
  const loaded = { trackingType: 'weight_reps' as const };
  const perf = (id: string, reps: number[], weightKg = 20, rpe?: number) => ({
    sessionId: id,
    date: '2026-12-01',
    sets: reps.map((r) => ({
      setType: 'working' as const,
      weightKg,
      reps: r,
      ...(rpe ? { rpe } : {}),
    })),
  });

  it('estimates e1RM with Epley within 1–12 reps', () => {
    expect(e1rm(100, 1)).toBe(100);
    expect(e1rm(100, 5)).toBe(116.7);
    expect(e1rm(100, 13)).toBeNull();
    expect(e1rm(0, 5)).toBeNull();
    expect(roundToStep(21.3, 2.5)).toBe(22.5);
    expect(roundToStep(21, 2.5)).toBe(20);
    expect(roundToStep(21.3, 0)).toBe(21.5);
  });

  it('starts, adds load, adds reps and deloads deterministically', () => {
    expect(suggestNext(item, loaded, []).kind).toBe('start');
    const up = suggestNext(item, loaded, [perf('s2', [12, 12, 12], 20, 8)]);
    expect(up).toMatchObject({ kind: 'increase_load', weightKg: 22.5, reps: [8, 12] });
    expect(suggestNext(item, loaded, [perf('s2', [12, 12, 12], 20, 9.5)]).kind).toBe('add_reps');
    expect(suggestNext(item, loaded, [perf('s2', [12, 12], 20)]).kind).toBe('add_reps');
    expect(suggestNext(item, loaded, [perf('s2', [10, 9, 8])])).toMatchObject({
      kind: 'add_reps',
      weightKg: 20,
    });
    const deload = suggestNext(item, loaded, [perf('s3', [7, 6, 6]), perf('s2', [8, 7, 6])]);
    expect(deload).toMatchObject({ kind: 'deload', weightKg: 17.5, basedOn: ['s3', 's2'] });
  });

  it('progresses bodyweight and timed work', () => {
    const bw = { trackingType: 'reps' as const, progressionIds: ['harder'] };
    expect(suggestNext(item, bw, [perf('s', [12, 12, 12], 0)])).toMatchObject({
      kind: 'progress_exercise',
      progressionExerciseId: 'harder',
    });
    expect(suggestNext(item, { trackingType: 'reps' }, [perf('s', [12, 12, 12], 0)])).toMatchObject(
      {
        kind: 'add_reps',
        reps: [10, 14],
      },
    );
    const hold = {
      sets: 3,
      durationSecRange: [30, 45] as [number, number],
      progression: { scheme: 'time' as const },
    };
    const timed = { trackingType: 'time' as const };
    const held = (sec: number) => ({
      sessionId: 's',
      date: 'd',
      sets: [1, 2, 3].map(() => ({ setType: 'working' as const, durationSec: sec })),
    });
    expect(suggestNext(hold, timed, [held(45)])).toMatchObject({
      kind: 'add_time',
      durationSec: 50,
    });
    expect(suggestNext(hold, timed, [held(35)])).toMatchObject({ kind: 'repeat', durationSec: 35 });
  });
});

describe('sessions and records', () => {
  const lib = new Map([
    [
      'squat',
      { primaryMuscles: ['quads', 'glutes'] as const, secondaryMuscles: ['hamstrings'] as const },
    ],
  ]) as unknown as Parameters<typeof sessionTotals>[1];

  it('computes totals without warm-ups', () => {
    const t = sessionTotals(
      [
        {
          exerciseId: 'squat',
          sets: [
            { setType: 'warmup', weightKg: 20, reps: 10 },
            { setType: 'working', weightKg: 40, reps: 8 },
            { setType: 'working', weightKg: 40, reps: 8 },
          ],
        },
      ],
      lib,
      new Date('2026-12-01T10:00:00Z'),
      new Date('2026-12-01T10:47:20Z'),
    );
    expect(t).toEqual({
      volumeKg: 640,
      setCount: 2,
      durationMin: 47,
      muscleSets: { quads: 2, glutes: 2, hamstrings: 1 },
    });
    expect(sessionTotals([], lib, new Date(0), new Date(10 * 3_600_000)).durationMin).toBe(300);
  });

  it('records a baseline, then only real improvements', () => {
    const at = (d: string) => new Date(`${d}T10:00:00Z`);
    const timeline = prTimeline(
      [
        {
          sessionId: 'b',
          achievedAt: at('2026-12-03'),
          sets: [{ setType: 'working', weightKg: 40, reps: 8 }],
        },
        {
          sessionId: 'a',
          achievedAt: at('2026-12-01'),
          sets: [
            { setType: 'working', weightKg: 40, reps: 6 },
            { setType: 'warmup', weightKg: 80, reps: 1 },
          ],
        },
        {
          sessionId: 'c',
          achievedAt: at('2026-12-05'),
          sets: [{ setType: 'working', weightKg: 40, reps: 7 }],
        },
      ],
      { trackingType: 'weight_reps' },
    );
    expect(timeline.filter((e) => e.sessionId === 'a').every((e) => e.baseline)).toBe(true);
    expect(timeline.find((e) => e.sessionId === 'a' && e.type === 'max_weight')!.value).toBe(40);
    const b = timeline
      .filter((e) => e.sessionId === 'b')
      .map((e) => e.type)
      .sort();
    expect(b).toEqual(['e1rm', 'max_volume_session']);
    expect(timeline.filter((e) => e.sessionId === 'c')).toEqual([]);
    expect(
      prTimeline(
        [
          {
            sessionId: 'x',
            achievedAt: at('2026-12-01'),
            sets: [{ setType: 'working', durationSec: 60 }],
          },
        ],
        { trackingType: 'time' },
      )[0],
    ).toMatchObject({ type: 'best_time', value: 60, unit: 'sec' });
  });
});

describe('local dates', () => {
  it('uses the user time zone', () => {
    const lateUtc = new Date('2026-12-23T20:00:00Z'); // 01:30 on 24 Dec in India
    expect(localDateIn('Asia/Kolkata', lateUtc)).toBe('2026-12-24');
    expect(localDateIn('UTC', lateUtc)).toBe('2026-12-23');
    expect(weekdayOf('2026-12-23')).toBe(3); // Wednesday
    expect(weekdayOf('2026-12-27')).toBe(0); // Sunday
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(planWeek('2026-12-01', '2026-12-07')).toBe(1);
    expect(planWeek('2026-12-01', '2026-12-08')).toBe(2);
    expect(planWeek('2026-12-10', '2026-12-01')).toBe(1);
  });

  it('chooses load increments by equipment and body part', () => {
    expect(incrementKg({ equipment: ['barbell'], movementPattern: 'squat' })).toBe(5);
    expect(incrementKg({ equipment: ['barbell'], movementPattern: 'push_h' })).toBe(2.5);
    expect(incrementKg({ equipment: ['kettlebell'], movementPattern: 'hinge' })).toBe(4);
    expect(incrementKg({ equipment: ['dumbbells'], movementPattern: 'push_v' })).toBe(2.5);
  });
});
