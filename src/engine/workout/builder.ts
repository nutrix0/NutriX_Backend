import type { IntensityCap } from '../targets.js';
import type { ConstraintTag, Experience, Goal } from '../vocab.js';
import {
  availableEquipment,
  isEligible,
  MAX_DIFFICULTY,
  type ExerciseFilterContext,
  type ExerciseInfo,
} from './exercise.js';
import {
  addMuscleSets,
  DEFAULT_WEEKDAYS,
  dayMinutes,
  RPE_CAP,
  type DayFocus,
  type PlanBody,
  type PlanDay,
  type PlanItem,
  type Text,
} from './plan.js';
import type { Equipment, MovementPattern, Muscle, Split, WorkoutLocation } from './vocab.js';

/**
 * Deterministic, template-based plan builder. Used for the starter plan, for the free tier
 * and as the fallback whenever AI generation fails validation. Same input → same plan.
 */
export const BUILDER_VERSION = '1.0.0';

export interface BuilderInput {
  goal: Goal;
  experience: Experience;
  location: WorkoutLocation;
  equipment: readonly Equipment[];
  daysPerWeek: number;
  sessionMinutes: number;
  preferredDays?: readonly number[] | undefined;
  constraintTags: readonly ConstraintTag[];
  intensityCap: IntensityCap;
  /** Weekly hard sets per muscle from the targets. */
  hardSetsPerMuscle: { min: number; max: number };
}

export const BUILDER_NOTES = [
  'volume_limited_by_time',
  'slot_skipped_no_exercise',
  'low_intensity_programme',
  'beginner_extra_days_as_recovery',
] as const;
export type BuilderNote = (typeof BUILDER_NOTES)[number];

export interface BuildResult {
  plan: PlanBody;
  notes: BuilderNote[];
}

type Role = 'main' | 'accessory' | 'core' | 'cardio' | 'mobility';

interface Slot {
  pattern: MovementPattern;
  role: Role;
  prefer?: readonly Muscle[];
}

const s = (pattern: MovementPattern, role: Role, prefer?: readonly Muscle[]): Slot =>
  prefer ? { pattern, role, prefer } : { pattern, role };

/** Slots per day focus, highest priority first. Lower slots are dropped when time runs out. */
const DAY_SLOTS: Record<Exclude<DayFocus, 'custom'>, readonly Slot[]> = {
  full_body_a: [
    s('squat', 'main'),
    s('push_h', 'main'),
    s('pull_h', 'main'),
    s('hinge', 'accessory'),
    s('core', 'core'),
    s('push_v', 'accessory'),
    s('isolation_upper', 'accessory', ['biceps', 'triceps']),
    s('cardio', 'cardio'),
  ],
  full_body_b: [
    s('hinge', 'main'),
    s('pull_v', 'main'),
    s('push_h', 'accessory'),
    s('lunge', 'accessory'),
    s('core', 'core'),
    s('pull_h', 'accessory', ['upper_back', 'rear_delts']),
    s('isolation_lower', 'accessory', ['hamstrings', 'calves']),
    s('cardio', 'cardio'),
  ],
  upper: [
    s('push_h', 'main'),
    s('pull_v', 'main'),
    s('push_v', 'accessory'),
    s('pull_h', 'accessory'),
    s('isolation_upper', 'accessory', ['biceps']),
    s('isolation_upper', 'accessory', ['triceps']),
    s('isolation_upper', 'accessory', ['side_delts']),
    s('core', 'core'),
  ],
  lower: [
    s('squat', 'main'),
    s('hinge', 'main'),
    s('lunge', 'accessory'),
    s('isolation_lower', 'accessory', ['hamstrings']),
    s('core', 'core'),
    s('isolation_lower', 'accessory', ['calves']),
    s('isolation_lower', 'accessory', ['glutes', 'quads']),
  ],
  push: [
    s('push_h', 'main'),
    s('push_v', 'main'),
    s('push_h', 'accessory', ['chest']),
    s('isolation_upper', 'accessory', ['side_delts']),
    s('isolation_upper', 'accessory', ['triceps']),
    s('core', 'core'),
  ],
  pull: [
    s('pull_v', 'main'),
    s('pull_h', 'main'),
    s('pull_h', 'accessory', ['rear_delts', 'upper_back']),
    s('isolation_upper', 'accessory', ['biceps']),
    s('core', 'core'),
    s('carry', 'accessory'),
  ],
  legs: [
    s('squat', 'main'),
    s('hinge', 'main'),
    s('lunge', 'accessory'),
    s('isolation_lower', 'accessory', ['quads']),
    s('isolation_lower', 'accessory', ['hamstrings']),
    s('isolation_lower', 'accessory', ['calves']),
    s('core', 'core'),
  ],
  circuit: [
    s('squat', 'accessory'),
    s('push_h', 'accessory'),
    s('pull_h', 'accessory'),
    s('hinge', 'accessory'),
    s('core', 'core'),
    s('mobility', 'mobility'),
    s('cardio', 'cardio'),
    s('lunge', 'accessory'),
  ],
  cardio_core: [
    s('cardio', 'cardio'),
    s('core', 'core'),
    s('rotation', 'core'),
    s('mobility', 'mobility'),
    s('core', 'core', ['obliques']),
  ],
  mobility: [
    s('mobility', 'mobility', ['hip_flexors']),
    s('mobility', 'mobility', ['upper_back']),
    s('mobility', 'mobility', ['hamstrings']),
    s('core', 'core'),
    s('mobility', 'mobility', ['glutes']),
    s('mobility', 'mobility'),
  ],
};

/** Patterns to try when a slot's own pattern has no eligible exercise. */
const FALLBACK_PATTERNS: Partial<Record<MovementPattern, readonly MovementPattern[]>> = {
  squat: ['lunge', 'isolation_lower'],
  lunge: ['squat', 'isolation_lower'],
  hinge: ['isolation_lower', 'core'],
  push_h: ['push_v', 'isolation_upper'],
  push_v: ['push_h', 'isolation_upper'],
  pull_h: ['pull_v', 'isolation_upper'],
  pull_v: ['pull_h', 'isolation_upper'],
  carry: ['core'],
  core: ['rotation'],
  rotation: ['core'],
  cardio: ['mobility'],
};

const FOCUS_TITLE: Record<DayFocus, Text> = {
  full_body_a: { en: 'Full body A', hi: 'फ़ुल बॉडी A' },
  full_body_b: { en: 'Full body B', hi: 'फ़ुल बॉडी B' },
  upper: { en: 'Upper body', hi: 'अपर बॉडी' },
  lower: { en: 'Lower body', hi: 'लोअर बॉडी' },
  push: { en: 'Push', hi: 'पुश' },
  pull: { en: 'Pull', hi: 'पुल' },
  legs: { en: 'Legs', hi: 'लेग्स' },
  circuit: { en: 'Gentle circuit', hi: 'हल्का सर्किट' },
  cardio_core: { en: 'Cardio & core', hi: 'कार्डियो और कोर' },
  mobility: { en: 'Mobility', hi: 'मोबिलिटी' },
  custom: { en: 'Workout', hi: 'वर्कआउट' },
};

const SPLIT_NAME: Record<Split, Text> = {
  full_body: { en: 'full body', hi: 'फ़ुल बॉडी' },
  upper_lower: { en: 'upper/lower', hi: 'अपर/लोअर' },
  ppl: { en: 'push/pull/legs', hi: 'पुश/पुल/लेग्स' },
  home_circuit: { en: 'gentle circuit', hi: 'हल्का सर्किट' },
  mobility: { en: 'mobility', hi: 'मोबिलिटी' },
};

const STRENGTH_FOCUSES: readonly DayFocus[] = [
  'full_body_a',
  'full_body_b',
  'upper',
  'lower',
  'push',
  'pull',
  'legs',
];

/** Chooses the weekly split and the focus of each training day. */
export function chooseSplit(
  input: Pick<BuilderInput, 'goal' | 'experience' | 'daysPerWeek' | 'intensityCap'>,
): { split: Split; focuses: DayFocus[]; notes: BuilderNote[] } {
  const n = input.daysPerWeek;
  const notes: BuilderNote[] = [];
  const alternate = (a: DayFocus, b: DayFocus, count: number) =>
    Array.from({ length: count }, (_, i) => (i % 2 === 0 ? a : b));

  if (input.goal === 'mobility') {
    return { split: 'mobility', focuses: alternate('mobility', 'circuit', n), notes };
  }
  if (input.intensityCap === 'low') {
    notes.push('low_intensity_programme');
    return { split: 'home_circuit', focuses: alternate('circuit', 'mobility', n), notes };
  }

  let split: Split;
  let focuses: DayFocus[];
  if (n <= 3) {
    split = 'full_body';
    focuses = alternate('full_body_a', 'full_body_b', n);
  } else if (input.experience === 'beginner') {
    // Beginners recover better on three strength days; extra days are light.
    split = 'full_body';
    focuses = [
      ...alternate('full_body_a', 'full_body_b', 3),
      ...alternate('cardio_core', 'mobility', n - 3),
    ];
    notes.push('beginner_extra_days_as_recovery');
  } else if (n === 4) {
    split = 'upper_lower';
    focuses = ['upper', 'lower', 'upper', 'lower'];
  } else if (n === 5) {
    split = 'ppl';
    focuses = ['push', 'pull', 'legs', 'upper', 'lower'];
  } else {
    split = 'ppl';
    focuses = ['push', 'pull', 'legs', 'push', 'pull', 'legs', 'mobility'].slice(
      0,
      n,
    ) as DayFocus[];
  }

  // Endurance: one strength day becomes a cardio day when there are three or more.
  if (input.goal === 'endurance' && n >= 3) {
    const last = focuses.findLastIndex((f) => STRENGTH_FOCUSES.includes(f));
    if (last >= 0) focuses[last] = 'cardio_core';
  }
  return { split, focuses, notes };
}

interface Prescription {
  sets: number;
  repRange?: [number, number];
  durationSecRange?: [number, number];
  restSec: number;
}

type Intent = 'strength' | 'hypertrophy' | 'general' | 'endurance';

function intentOf(goal: Goal): Intent {
  switch (goal) {
    case 'strength':
      return 'strength';
    case 'muscle_gain':
    case 'weight_gain':
      return 'hypertrophy';
    case 'endurance':
      return 'endurance';
    default:
      return 'general';
  }
}

const LOADED_REPS: Record<Intent, { main: [number, number]; accessory: [number, number] }> = {
  strength: { main: [4, 6], accessory: [6, 10] },
  hypertrophy: { main: [6, 10], accessory: [10, 15] },
  general: { main: [8, 12], accessory: [12, 15] },
  endurance: { main: [12, 15], accessory: [15, 20] },
};
const BODYWEIGHT_REPS: Record<Intent, [number, number]> = {
  strength: [5, 10],
  hypertrophy: [8, 15],
  general: [10, 15],
  endurance: [15, 25],
};
const REST_SEC: Record<Intent, { main: number; accessory: number }> = {
  strength: { main: 150, accessory: 90 },
  hypertrophy: { main: 120, accessory: 75 },
  general: { main: 90, accessory: 60 },
  endurance: { main: 60, accessory: 45 },
};

function prescribe(
  ex: ExerciseInfo,
  role: Role,
  input: BuilderInput,
  focus: DayFocus,
): Prescription {
  const intent = intentOf(input.goal);
  const beginner = input.experience === 'beginner';
  const low = input.intensityCap === 'low';
  const mainish = role === 'main';
  const baseSets = mainish ? (input.experience === 'advanced' ? 4 : 3) : beginner ? 2 : 3;

  const timed = ex.trackingType === 'time' || ex.trackingType === 'distance_time';
  if (
    timed &&
    (role === 'cardio' || ex.movementPattern === 'cardio' || ex.trackingType === 'distance_time')
  ) {
    const dedicated = focus === 'cardio_core';
    const minutes: [number, number] = dedicated ? (beginner || low ? [12, 20] : [20, 30]) : [5, 10];
    return { sets: 1, durationSecRange: [minutes[0] * 60, minutes[1] * 60], restSec: 60 };
  }
  if (timed && (role === 'mobility' || ex.movementPattern === 'mobility')) {
    return { sets: 2, durationSecRange: [30, 45], restSec: 15 };
  }
  if (timed) {
    return {
      sets: beginner ? 2 : 3,
      durationSecRange: beginner || low ? [20, 30] : [30, 45],
      restSec: 45,
    };
  }
  // Rep-based exercises in mobility or cardio slots.
  if (role === 'mobility' || ex.movementPattern === 'mobility') {
    return { sets: 2, repRange: [8, 12], restSec: 15 };
  }
  if (role === 'cardio' || ex.movementPattern === 'cardio') {
    return { sets: 2, repRange: low || beginner ? [10, 15] : [15, 25], restSec: 30 };
  }
  const rest = REST_SEC[intent][mainish ? 'main' : 'accessory'] + (low ? 15 : 0);
  if (ex.trackingType === 'reps') {
    return { sets: baseSets, repRange: [...BODYWEIGHT_REPS[intent]], restSec: rest };
  }
  let reps = LOADED_REPS[intent][mainish ? 'main' : 'accessory'];
  // Beginners and low-intensity users don't train in low rep ranges.
  if ((beginner || low) && reps[0] < 8) reps = [8, 12];
  return { sets: baseSets, repRange: [...reps], restSec: rest };
}

const LOWER_PATTERNS: readonly MovementPattern[] = ['squat', 'hinge', 'lunge', 'isolation_lower'];

/** Smallest sensible load jump for an exercise. */
export function incrementKg(ex: Pick<ExerciseInfo, 'equipment' | 'movementPattern'>): number {
  const lower = LOWER_PATTERNS.includes(ex.movementPattern);
  if (ex.equipment.includes('kettlebell')) return 4;
  if (ex.equipment.includes('dumbbells')) return 2.5;
  if (
    ex.equipment.some(
      (e) => e === 'barbell' || e === 'machine' || e === 'smith_machine' || e === 'cable',
    )
  ) {
    return lower ? 5 : 2.5;
  }
  return 2.5;
}

function targetRpe(role: Role, input: BuilderInput): number | undefined {
  if (role === 'mobility' || role === 'cardio') return undefined;
  const cap = RPE_CAP[input.intensityCap];
  const wanted = input.experience === 'beginner' ? 7 : 8;
  return Math.min(cap, wanted);
}

const TARGET_DIFFICULTY: Record<Experience, number> = { beginner: 2, intermediate: 3, advanced: 4 };

/** Score bonus for a preferred exercise; larger than every other scoring term combined. */
export const PREFERRED_BOOST = 50;

function score(
  ex: ExerciseInfo,
  slot: Slot,
  input: BuilderInput,
  usedToday: ReadonlySet<string>,
  usedInPlan: ReadonlySet<string>,
  loadable: boolean,
  preferred: ReadonlySet<string>,
): number {
  let total = preferred.has(ex.id) ? PREFERRED_BOOST : 0;
  if (slot.prefer?.some((m) => ex.primaryMuscles.includes(m))) total += 20;
  if (slot.role === 'main') {
    if (ex.mechanics === 'compound') total += 8;
    if (loadable && ex.trackingType === 'weight_reps') total += 4;
    if (input.experience === 'beginner' && !ex.unilateral) total += 2;
  } else if (slot.pattern.startsWith('isolation') && ex.mechanics === 'isolation') {
    total += 3;
  }
  if (slot.role === 'cardio' && input.intensityCap !== 'high' && ex.impact === 'low') total += 3;
  total -=
    2 *
    Math.abs(
      ex.difficulty -
        Math.min(TARGET_DIFFICULTY[input.experience], MAX_DIFFICULTY[input.experience]),
    );
  if (usedToday.has(ex.id)) total -= 100;
  if (usedInPlan.has(ex.id)) total -= 6;
  return total;
}

function pick(
  slot: Slot,
  candidates: readonly ExerciseInfo[],
  input: BuilderInput,
  usedToday: ReadonlySet<string>,
  usedInPlan: ReadonlySet<string>,
  loadable: boolean,
  preferred: ReadonlySet<string>,
): ExerciseInfo | undefined {
  for (const pattern of [slot.pattern, ...(FALLBACK_PATTERNS[slot.pattern] ?? [])]) {
    const pool = candidates.filter((ex) => ex.movementPattern === pattern && !usedToday.has(ex.id));
    if (!pool.length) continue;
    const ranked = pool
      .map((ex) => ({
        ex,
        score: score(ex, slot, input, usedToday, usedInPlan, loadable, preferred),
      }))
      .sort((a, b) => b.score - a.score || a.ex.slug.localeCompare(b.ex.slug));
    return ranked[0]?.ex;
  }
  return undefined;
}

function scheduleFor(input: BuilderInput): number[] {
  const preferred = input.preferredDays?.length === input.daysPerWeek ? input.preferredDays : null;
  return [...(preferred ?? DEFAULT_WEEKDAYS[input.daysPerWeek] ?? [1])].sort((a, b) => a - b);
}

/** Movement patterns a day focus can use (its slots' patterns and their fallbacks). */
export function focusPatterns(focus: Exclude<DayFocus, 'custom'>): MovementPattern[] {
  const out = new Set<MovementPattern>();
  for (const slot of DAY_SLOTS[focus]) {
    out.add(slot.pattern);
    for (const p of FALLBACK_PATTERNS[slot.pattern] ?? []) out.add(p);
  }
  return [...out];
}

/**
 * Builds a plan from the library. Throws only if the library has nothing usable at all.
 * `preferred` lists exercise ids to favour per day focus (e.g. chosen by the AI): they win their
 * slot when eligible and of the slot's pattern; prescriptions and time fitting stay the same.
 */
export function buildPlan(
  input: BuilderInput,
  library: readonly ExerciseInfo[],
  preferred: Readonly<Partial<Record<DayFocus, readonly string[]>>> = {},
): BuildResult {
  const ctx: ExerciseFilterContext = {
    location: input.location,
    equipment: input.equipment,
    experience: input.experience,
    constraintTags: input.constraintTags,
    intensityCap: input.intensityCap,
  };
  const candidates = library.filter((ex) => isEligible(ex, ctx));
  const byId = new Map(library.map((ex) => [ex.id, ex]));
  const have = availableEquipment(input.location, input.equipment);
  const loadable = ['dumbbells', 'barbell', 'kettlebell', 'machine', 'cable'].some((e) =>
    have.has(e as never),
  );
  const { split, focuses, notes } = chooseSplit(input);
  const noteSet = new Set<BuilderNote>(notes);
  const usedInPlan = new Set<string>();
  const budget = input.sessionMinutes * 1.05;

  // Repeated focuses (A/B/A, PPL twice) reuse the same exercises, as real programmes do:
  // each focus is built once, balanced with its weekly count, then copied to its days.
  const mainItems = new Set<PlanItem>();
  const templates = new Map<DayFocus, PlanItem[]>();
  for (const focus of focuses) {
    if (!templates.has(focus)) {
      templates.set(focus, buildDay(focus as Exclude<DayFocus, 'custom'>, templates.size));
    }
  }
  const multiplicity = new Map<DayFocus, number>();
  for (const f of focuses) multiplicity.set(f, (multiplicity.get(f) ?? 0) + 1);
  balanceVolume(templates, multiplicity, mainItems, input, byId, budget, noteSet);

  const days: PlanDay[] = focuses.map((focus, dayIndex) => {
    const items = (templates.get(focus) ?? []).map((it) => ({
      ...it,
      itemId: `d${dayIndex}-${it.order}`,
    }));
    return {
      dayIndex,
      title: FOCUS_TITLE[focus],
      focus,
      focusMuscles: musclesOf(items),
      estimatedMinutes: dayMinutes(items, byId),
      items,
    };
  });

  function buildDay(focus: Exclude<DayFocus, 'custom'>, dayIndex: number): PlanItem[] {
    const favour = new Set(preferred[focus] ?? []);
    const items: PlanItem[] = [];
    const usedToday = new Set<string>();
    const isCardioOptional = (slot: Slot) =>
      slot.role === 'cardio' &&
      STRENGTH_FOCUSES.includes(focus) &&
      !(['weight_loss', 'fat_loss', 'endurance', 'general_fitness'] as Goal[]).includes(input.goal);

    for (const slot of DAY_SLOTS[focus]) {
      if (isCardioOptional(slot)) continue;
      const ex = pick(slot, candidates, input, usedToday, usedInPlan, loadable, favour);
      if (!ex) {
        noteSet.add('slot_skipped_no_exercise');
        continue;
      }
      const rx = prescribe(ex, slot.role, input, focus);
      const item: PlanItem = {
        itemId: `d${dayIndex}-${items.length + 1}`,
        exerciseId: ex.id,
        order: items.length + 1,
        sets: rx.sets,
        restSec: rx.restSec,
        ...(rx.repRange ? { repRange: rx.repRange } : {}),
        ...(rx.durationSecRange ? { durationSecRange: rx.durationSecRange } : {}),
        ...(targetRpe(slot.role, input) !== undefined
          ? { targetRpe: targetRpe(slot.role, input) }
          : {}),
        progression:
          ex.trackingType === 'weight_reps'
            ? { scheme: 'double_progression', incrementKg: incrementKg(ex) }
            : ex.trackingType === 'reps'
              ? { scheme: 'double_progression' }
              : { scheme: 'time' },
      };
      const next = [...items, item];
      // Keep at least two exercises; otherwise stop adding once the session is full.
      if (items.length >= 2 && dayMinutes(next, byId) > budget) {
        if (slot.role === 'main') noteSet.add('volume_limited_by_time');
        continue;
      }
      items.push(item);
      if (slot.role === 'main') mainItems.add(item);
      usedToday.add(ex.id);
      usedInPlan.add(ex.id);
    }
    fitToTime(items);
    return items;
  }

  /** Makes a day fit the session length, giving up the least important things first. */
  function fitToTime(items: PlanItem[]): void {
    const over = () => dayMinutes(items, byId) > budget;
    if (over()) noteSet.add('volume_limited_by_time');
    const biggest = (floor: number) =>
      [...items]
        .filter((i) => i.sets > floor)
        .sort((a, b) => b.sets - a.sets || b.order - a.order)[0];
    // 1. Fewer sets, but keep two per exercise.
    for (let it = biggest(2); over() && it; it = biggest(2)) it.sets -= 1;
    // 2. Drop the lowest-priority exercises, keeping at least two.
    while (over() && items.length > 2) items.pop();
    // 3. Single sets.
    for (let it = biggest(1); over() && it; it = biggest(1)) it.sets -= 1;
    // 4. Shorter timed work and rests.
    for (let step = 0; over() && step < 10; step++) {
      for (const it of items) {
        if (it.durationSecRange) {
          const [lo, hi] = it.durationSecRange;
          it.durationSecRange = [
            Math.max(20, Math.round(lo * 0.8)),
            Math.max(20, Math.round(hi * 0.8)),
          ];
        }
        it.restSec = Math.max(30, Math.round(it.restSec * 0.8));
      }
    }
    if (items.some((i, idx) => i.order !== idx + 1)) items.forEach((i, idx) => (i.order = idx + 1));
  }

  function musclesOf(items: readonly PlanItem[]): Muscle[] {
    const sets: Partial<Record<Muscle, number>> = {};
    for (const item of items) {
      const ex = byId.get(item.exerciseId);
      if (ex) addMuscleSets(sets, ex, item.sets);
    }
    return (Object.entries(sets) as [Muscle, number][])
      .filter(([m, n]) => m !== 'cardio' && n >= 2)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([m]) => m);
  }

  const weekdays = scheduleFor(input);
  const plan: PlanBody = {
    name: {
      en: `${input.daysPerWeek}-day ${SPLIT_NAME[split].en} plan`,
      hi: `${input.daysPerWeek}-दिन ${SPLIT_NAME[split].hi ?? SPLIT_NAME[split].en} प्लान`,
    },
    goal: input.goal,
    weeks: 6,
    split,
    schedule: weekdays.map((weekday, i) => ({ weekday, dayIndex: i })),
    days,
  };
  return { plan, notes: [...noteSet].sort() };
}

/**
 * Nudges sets so each trained muscle's weekly volume sits inside the target range where time
 * allows. Works on one template per focus, counting how often it repeats in the week. Trims
 * accessories before main lifts (which keep at least three sets), then adds sets where low.
 */
function balanceVolume(
  templates: ReadonlyMap<DayFocus, PlanItem[]>,
  multiplicity: ReadonlyMap<DayFocus, number>,
  mainItems: ReadonlySet<PlanItem>,
  input: BuilderInput,
  byId: ReadonlyMap<string, ExerciseInfo>,
  budget: number,
  notes: Set<BuilderNote>,
): void {
  const { min, max } = input.hardSetsPerMuscle;
  const entries = [...templates].flatMap(([focus, items]) =>
    items.map((item) => ({
      focus,
      items,
      item,
      ex: byId.get(item.exerciseId),
      times: multiplicity.get(focus) ?? 1,
    })),
  );
  const weekly = () => {
    const out: Partial<Record<Muscle, number>> = {};
    for (const e of entries) if (e.ex) addMuscleSets(out, e.ex, e.item.sets * e.times);
    return out;
  };
  const trains = (e: (typeof entries)[number], m: Muscle, primaryOnly = false) =>
    !!e.ex &&
    (e.ex.primaryMuscles.includes(m) || (!primaryOnly && e.ex.secondaryMuscles.includes(m)));

  // 1. Trim muscles above the maximum.
  for (let guard = 0; guard < 500; guard++) {
    const volume = weekly();
    const over = (Object.entries(volume) as [Muscle, number][])
      .filter(([m, n]) => m !== 'cardio' && n > max)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (!over) break;
    const muscle = over[0];
    const floorOf = (e: (typeof entries)[number], pass: number) =>
      pass === 0 ? (mainItems.has(e.item) ? 3 : 2) : 1;
    let reducible: (typeof entries)[number] | undefined;
    for (let pass = 0; pass < 2 && !reducible; pass++) {
      reducible = entries
        .filter((e) => trains(e, muscle) && e.item.sets > floorOf(e, pass))
        .sort(
          (a, b) =>
            Number(mainItems.has(a.item)) - Number(mainItems.has(b.item)) ||
            Number(trains(b, muscle, true)) - Number(trains(a, muscle, true)) ||
            b.item.sets - a.item.sets ||
            a.item.itemId.localeCompare(b.item.itemId),
        )[0];
    }
    if (!reducible) break;
    reducible.item.sets -= 1;
  }

  // 2. Add sets to muscles below the minimum, if the session has time and nothing goes over.
  for (let guard = 0; guard < 500; guard++) {
    const volume = weekly();
    const trained = new Set(entries.flatMap((e) => e.ex?.primaryMuscles ?? []));
    const under = [...trained]
      .filter((m) => m !== 'cardio' && (volume[m] ?? 0) < min)
      .sort((a, b) => (volume[a] ?? 0) - (volume[b] ?? 0) || a.localeCompare(b));
    let added = false;
    for (const muscle of under) {
      const candidate = entries
        .filter((e) => {
          if (!e.ex || !trains(e, muscle, true) || !e.item.repRange || e.item.sets >= 5)
            return false;
          if (!STRENGTH_FOCUSES.includes(e.focus) && e.focus !== 'circuit') return false;
          const trial = e.items.map((it) => (it === e.item ? { ...it, sets: it.sets + 1 } : it));
          if (dayMinutes(trial, byId) > budget) return false;
          const extra: Partial<Record<Muscle, number>> = {};
          addMuscleSets(extra, e.ex, e.times);
          return (Object.entries(extra) as [Muscle, number][]).every(
            ([m, n]) => m === 'cardio' || (volume[m] ?? 0) + n <= max,
          );
        })
        .sort(
          (a, b) =>
            Number(mainItems.has(b.item)) - Number(mainItems.has(a.item)) ||
            a.item.sets - b.item.sets ||
            a.item.itemId.localeCompare(b.item.itemId),
        )[0];
      if (candidate) {
        candidate.item.sets += 1;
        added = true;
        break;
      }
    }
    if (!added) {
      if (under.length && [...templates.keys()].some((f) => STRENGTH_FOCUSES.includes(f))) {
        notes.add('volume_limited_by_time');
      }
      break;
    }
  }
}
