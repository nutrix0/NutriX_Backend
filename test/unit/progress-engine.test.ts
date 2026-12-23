import { describe, expect, it } from 'vitest';
import {
  consistencyHeatmap,
  dailyStreak,
  dueWithin,
  e1rmProgression,
  goalPace,
  inQuietHours,
  insights,
  intakeVsTarget,
  localTimeIn,
  mean,
  minutesOf,
  mondayOf,
  newlyEarned,
  progressTowards,
  scheduledDates,
  setsPerMuscle,
  weightTrend,
  workoutAdherence,
  workoutStreak,
  type AchievementStats,
} from '../../src/engine/progress/index.js';
import { weekdayOf } from '../../src/engine/workout/session.js';
import { fontRuns } from '../../src/modules/progress/report-pdf.js';

// Every expected number below is worked out by hand in the comment next to it.

describe('weight trend', () => {
  it('never makes a statement from too few weigh-ins or too short a span', () => {
    expect(weightTrend([]).statement).toBe('insufficient_data');
    const one = weightTrend([{ localDate: '2026-12-01', weightKg: 70 }]);
    expect(one).toMatchObject({
      statement: 'insufficient_data',
      rateKgPerWeek: null,
      latestKg: 70,
      n: 1,
    });
    expect(one.points[0]?.bandLowKg).toBeNull();
    // Three weigh-ins but only six days apart.
    const short = weightTrend([
      { localDate: '2026-12-01', weightKg: 70 },
      { localDate: '2026-12-04', weightKg: 69 },
      { localDate: '2026-12-07', weightKg: 68 },
    ]);
    expect(short.statement).toBe('insufficient_data');
  });

  it('three weekly weigh-ins: OLS rate, EMA and band match the hand calculation', () => {
    const t = weightTrend([
      { localDate: '2026-12-15', weightKg: 68.6 },
      { localDate: '2026-12-01', weightKg: 70 },
      { localDate: '2026-12-08', weightKg: 69.3 },
    ]);
    // x = 0, 7, 14 days; y = 70, 69.3, 68.6 → slope −0.1 kg/day = −0.7 kg/week.
    expect(t.rateKgPerWeek).toBeCloseTo(-0.7, 6);
    // n = 3 → no confidence interval → low confidence.
    expect(t.ci95KgPerWeek).toBeNull();
    expect(t).toMatchObject({
      statement: 'losing',
      confidence: 'low',
      n: 3,
      spanDays: 14,
      latestKg: 68.6,
    });
    // Half-life 7 days, 7-day gaps → α = 0.5: 70 → 69.65 → 69.125.
    expect(t.points.map((p) => p.emaKg)).toEqual([70, 69.65, expect.closeTo(69.13, 2)]);
    // Residuals 0, −0.35, −0.525 → RMS √(0.398125/3) = 0.36429 → ×1.96 = 0.71401.
    expect(t.points[2]?.bandLowKg).toBeCloseTo(68.41, 2);
    expect(t.points[2]?.bandHighKg).toBeCloseTo(69.84, 2);
  });

  it('flat weight over three weeks is "stable" with a confidence interval', () => {
    const t = weightTrend([
      { localDate: '2026-12-01', weightKg: 70 },
      { localDate: '2026-12-08', weightKg: 70.05 },
      { localDate: '2026-12-15', weightKg: 69.95 },
      { localDate: '2026-12-22', weightKg: 70 },
    ]);
    // Σdx·dy = (−10.5)(0) + (−3.5)(0.05) + (3.5)(−0.05) + 0 = −0.35; Σdx² = 245
    // → −0.001429 kg/day = −0.01 kg/week.
    expect(t.rateKgPerWeek).toBeCloseTo(-0.01, 3);
    expect(t.statement).toBe('stable');
    expect(t.confidence).toBe('normal');
    expect(t.ci95KgPerWeek).not.toBeNull();
  });

  it('a noisy rate whose interval spans zero is "no clear change", not a claim', () => {
    const t = weightTrend([
      { localDate: '2026-12-01', weightKg: 70 },
      { localDate: '2026-12-08', weightKg: 71.5 },
      { localDate: '2026-12-15', weightKg: 69 },
      { localDate: '2026-12-22', weightKg: 71.2 },
    ]);
    expect(Math.abs(t.rateKgPerWeek ?? 0)).toBeGreaterThanOrEqual(0.1);
    expect(t.statement).toBe('no_clear_change');
  });

  it('compares the measured rate with the planned rate', () => {
    const at = (rate: number) => ({ statement: 'losing' as const, rateKgPerWeek: rate });
    expect(goalPace(at(-0.5), -0.5)).toBe('on_track');
    expect(goalPace(at(-0.1), -0.5)).toBe('slower_than_planned'); // ratio 0.2 < 0.5
    expect(goalPace(at(-1.2), -0.5)).toBe('faster_than_planned'); // ratio 2.4 > 2
    expect(goalPace(at(0.3), 0.25)).toBe('on_track'); // ratio 1.2
    expect(goalPace(at(0.2), 0)).toBe('on_track'); // maintenance ±0.25
    expect(goalPace(at(-0.4), 0)).toBe('faster_than_planned');
    expect(goalPace({ statement: 'insufficient_data', rateKgPerWeek: null }, -0.5)).toBe('unknown');
  });
});

describe('streaks', () => {
  it('daily streak may end yesterday; a two-day gap resets it', () => {
    const dates = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05', '2026-12-06'];
    expect(dailyStreak(dates, '2026-12-06')).toEqual({
      current: 2,
      longest: 3,
      lastLocalDate: '2026-12-06',
    });
    expect(dailyStreak(dates, '2026-12-07').current).toBe(2); // today not logged yet
    expect(dailyStreak(dates, '2026-12-08').current).toBe(0);
    expect(dailyStreak([], '2026-12-08')).toEqual({ current: 0, longest: 0, lastLocalDate: null });
    // Future dates (device clock ahead) are ignored.
    expect(dailyStreak(['2026-12-09'], '2026-12-08').current).toBe(0);
  });

  it('workout streak: make-ups, one freeze per week, then a reset', () => {
    expect(weekdayOf('2026-12-21')).toBe(1); // Monday
    const scheduled = scheduledDates(
      [{ startLocalDate: '2026-12-21', weekdays: [1, 3, 5] }],
      '2026-12-01',
      '2027-01-04',
    );
    expect(scheduled).toEqual([
      '2026-12-21',
      '2026-12-23',
      '2026-12-25',
      '2026-12-28',
      '2026-12-30',
      '2027-01-01',
      '2027-01-04',
    ]);
    const completed = ['2026-12-21', '2026-12-23', '2026-12-26', '2026-12-30', '2027-01-04'];
    // Mon 21 ✓ (1), Wed 23 ✓ (2), Fri 25 missed but made up Sat 26 (3), Mon 28 missed → freeze of
    // the week of 28 Dec, Wed 30 ✓ (4), Fri 1 Jan missed (same week, freeze used) → reset at Mon 4,
    // Mon 4 ✓ (1).
    const s = workoutStreak({ scheduled, completed, today: '2027-01-04' });
    expect(s).toMatchObject({ current: 1, longest: 4, lastLocalDate: '2027-01-04' });
    // On Sat 2 Jan the Friday miss is still inside its make-up window: no reset yet.
    expect(workoutStreak({ scheduled, completed, today: '2027-01-02' }).current).toBe(4);
    // Today's scheduled workout not done yet doesn't break anything.
    expect(
      workoutStreak({ scheduled, completed: ['2026-12-21'], today: '2026-12-23' }).current,
    ).toBe(1);
    // Without freezes the Monday miss resets the streak at Wednesday.
    expect(
      workoutStreak({ scheduled, completed, today: '2026-12-30', freezesPerWeek: 0 }),
    ).toMatchObject({
      current: 1,
      longest: 3,
    });
  });

  it('scheduled dates follow each plan until the next one starts', () => {
    const dates = scheduledDates(
      [
        { startLocalDate: '2026-12-28', weekdays: [2, 4] },
        { startLocalDate: '2026-12-21', weekdays: [1, 3, 5] },
      ],
      '2026-12-01',
      '2027-01-03',
    );
    // Plan A (Mon/Wed/Fri) 21–27 Dec, plan B (Tue/Thu) from 28 Dec.
    expect(dates).toEqual(['2026-12-21', '2026-12-23', '2026-12-25', '2026-12-29', '2026-12-31']);
    expect(mondayOf('2027-01-03')).toBe('2026-12-28');
  });
});

describe('adherence and intake', () => {
  it('counts make-ups and extra sessions', () => {
    const a = workoutAdherence(
      ['2026-12-21', '2026-12-23', '2026-12-25'],
      ['2026-12-21', '2026-12-26', '2026-12-27'],
      '2026-12-21',
      '2026-12-27',
    );
    // 21 ✓; 23 missed (no unscheduled session on 24); 25 made up on 26; 27 is extra.
    expect(a).toEqual({ scheduled: 3, done: 2, extra: 1, pct: 67 });
    expect(workoutAdherence([], [], '2026-12-21', '2026-12-27').pct).toBeNull();
  });

  it('intake vs target ignores days with nothing logged', () => {
    const s = intakeVsTarget(
      [
        { localDate: '2026-12-21', entries: 3, kcal: 2100, proteinG: 95 },
        { localDate: '2026-12-22', entries: 0, kcal: 0, proteinG: 0 },
        { localDate: '2026-12-23', entries: 2, kcal: 2400, proteinG: 80 },
        { localDate: '2026-12-24', entries: 1, kcal: 1500, proteinG: 60 },
      ],
      { kcal: 2000, kcalRange: { min: 1800, max: 2200 }, proteinG: 100 },
    );
    // Averages over the 3 logged days: (2100+2400+1500)/3 = 2000; (95+80+60)/3 = 78.33.
    expect(s).toMatchObject({
      loggedDays: 3,
      avgKcal: 2000,
      avgProteinG: 78.3,
      daysInRange: 1,
      daysAboveRange: 1,
      daysBelowRange: 1,
      daysProteinMet: 1, // 95 ≥ 90% of 100
    });
    expect(s.days[0]).toMatchObject({
      kcalPct: 105,
      proteinPct: 95,
      inRange: true,
      proteinMet: true,
    });
    expect(s.days[1]).toMatchObject({ logged: false, kcal: null, inRange: null });
  });

  it('heatmap levels add one point per habit', () => {
    const h = consistencyHeatmap('2026-12-21', '2026-12-23', {
      workout: new Set(['2026-12-21']),
      logged: new Set(['2026-12-21', '2026-12-22']),
      water: new Set(['2026-12-21']),
    });
    expect(h.map((d) => d.level)).toEqual([3, 1, 0]);
    expect(mean([7, 6, null, 6.5])).toBe(6.5);
    expect(mean([])).toBeNull();
  });
});

describe('insights', () => {
  const intake = intakeVsTarget(
    [
      { localDate: '2026-12-21', entries: 3, kcal: 2100, proteinG: 95 },
      { localDate: '2026-12-22', entries: 2, kcal: 2400, proteinG: 80 },
      { localDate: '2026-12-23', entries: 1, kcal: 1500, proteinG: 60 },
    ],
    { kcal: 2000, kcalRange: { min: 1800, max: 2200 }, proteinG: 100 },
  );
  const base = {
    elapsedDays: 4,
    weight: { statement: 'losing' as const, rateKgPerWeek: -0.5, n: 5 },
    pace: 'on_track' as const,
    weightGoalActive: true,
    intake,
    showCalories: true,
    workouts: { scheduled: 3, done: 2, extra: 0, pct: 67 },
    water: { daysMet: 1, daysLogged: 3 },
    sleep: { avgHours: 6.5, nights: 3 },
    newRecords: 2,
  };

  it('produces the expected codes and parameters', () => {
    const codes = insights(base);
    expect(codes.map((c) => c.code)).toEqual([
      'weight_trend_on_track',
      'protein_below_target_most_days',
      'workouts_mostly_done',
      'water_below_target_most_days',
      'sleep_short',
      'new_personal_records',
    ]);
    expect(codes[1]).toEqual({
      code: 'protein_below_target_most_days',
      tone: 'attention',
      params: { days: 2, loggedDays: 3 },
    });
    expect(codes[0]?.params).toEqual({ rateKgPerWeek: 0.5 });
  });

  it('stays quiet without enough data and never mentions calories when they are hidden', () => {
    const quiet = insights({
      ...base,
      weight: { statement: 'insufficient_data', rateKgPerWeek: null, n: 1 },
      intake: { ...intake, loggedDays: 2 },
      water: { daysMet: 2, daysLogged: 2 },
      sleep: { avgHours: 5, nights: 2 },
      newRecords: 0,
      workouts: { scheduled: 0, done: 0, extra: 0, pct: null },
    });
    expect(quiet.map((c) => c.code)).toEqual(['weight_need_more_weigh_ins']);

    const allInRange = intakeVsTarget(
      ['2026-12-21', '2026-12-22', '2026-12-23'].map((localDate) => ({
        localDate,
        entries: 2,
        kcal: 2000,
        proteinG: 100,
      })),
      { kcal: 2000, kcalRange: { min: 1800, max: 2200 }, proteinG: 100 },
    );
    const shown = insights({ ...base, intake: allInRange }).map((c) => c.code);
    expect(shown).toContain('calories_in_range_most_days');
    const hidden = insights({ ...base, intake: allInRange, showCalories: false }).map(
      (c) => c.code,
    );
    expect(hidden.some((c) => c.startsWith('calories_'))).toBe(false);
  });

  it('flags logging gaps', () => {
    const few = intakeVsTarget(
      [{ localDate: '2026-12-21', entries: 1, kcal: 1800, proteinG: 90 }],
      {
        kcal: 2000,
        kcalRange: { min: 1800, max: 2200 },
        proteinG: 100,
      },
    );
    expect(insights({ ...base, intake: few, elapsedDays: 7 }).map((c) => c.code)).toContain(
      'logging_gaps',
    );
  });
});

describe('achievements', () => {
  const stats: AchievementStats = {
    workouts_completed: 3,
    personal_records: 0,
    workout_streak_longest: 3,
    logging_streak_longest: 7,
    water_streak_longest: 0,
    food_log_days: 7,
    weigh_ins: 1,
    sleep_logs: 0,
    max_daily_steps: 0,
    total_volume_kg: 1200,
  };
  const rules = [
    { code: 'first_workout', metric: 'workouts_completed' as const, threshold: 1 },
    { code: 'ten_workouts', metric: 'workouts_completed' as const, threshold: 10 },
    { code: 'first_pr', metric: 'personal_records' as const, threshold: 1 },
    { code: 'logging_week', metric: 'logging_streak_longest' as const, threshold: 7 },
  ];
  it('awards each badge once', () => {
    expect(newlyEarned(rules, stats, new Set())).toEqual(['first_workout', 'logging_week']);
    expect(newlyEarned(rules, stats, new Set(['first_workout', 'logging_week']))).toEqual([]);
    expect(progressTowards(rules[1]!, stats)).toBeCloseTo(0.3);
  });
});

describe('local time and quiet hours', () => {
  it('converts an instant to local clocks in IST and New York', () => {
    const at = new Date('2026-12-23T00:30:00Z');
    expect(localTimeIn('Asia/Kolkata', at)).toMatchObject({
      localDate: '2026-12-23',
      hour: 6,
      minute: 0,
      weekday: 3,
    });
    expect(localTimeIn('America/New_York', at)).toMatchObject({
      localDate: '2026-12-22',
      hour: 19,
      minute: 30,
    });
  });

  it('handles quiet hours that wrap midnight', () => {
    const quiet = { start: '22:00', end: '07:00' };
    expect(inQuietHours(minutesOf('23:00'), quiet)).toBe(true);
    expect(inQuietHours(minutesOf('06:59'), quiet)).toBe(true);
    expect(inQuietHours(minutesOf('07:00'), quiet)).toBe(false);
    expect(inQuietHours(minutesOf('21:59'), quiet)).toBe(false);
    expect(inQuietHours(minutesOf('13:00'), { start: '13:00', end: '14:00' })).toBe(true);
    expect(inQuietHours(minutesOf('13:00'), { start: '09:00', end: '09:00' })).toBe(false);
  });

  it('matches each reminder time to exactly one 15-minute run', () => {
    const now = (hhmm: string) => ({
      localDate: '2026-12-23',
      weekday: 3,
      hour: 0,
      minute: 0,
      minuteOfDay: minutesOf(hhmm),
    });
    expect(dueWithin('18:30', now('18:30'), 15)).toBe(true);
    expect(dueWithin('18:30', now('18:44'), 15)).toBe(true);
    expect(dueWithin('18:30', now('18:45'), 15)).toBe(false);
    expect(dueWithin('18:30', now('18:29'), 15)).toBe(false);
    expect(dueWithin('23:55', now('00:05'), 15)).toBe(true);
    expect(() => minutesOf('25:00')).toThrow();
  });
});

describe('strength series', () => {
  it('best e1RM per session date, change only with two or more sessions', () => {
    const w = (weightKg: number, reps: number) => ({ setType: 'working' as const, weightKg, reps });
    const series = e1rmProgression([
      // Epley: 20 × (1 + 10/30) = 26.7; 22 × (1 + 8/30) = 27.9 → best 27.9.
      {
        localDate: '2026-12-21',
        exercises: [{ exerciseId: 'squat', sets: [w(20, 10), w(22, 8)] }],
      },
      // Warm-ups and sets over 12 reps don't count: 30 × (1 + 5/30) = 35.
      {
        localDate: '2026-12-24',
        exercises: [
          {
            exerciseId: 'squat',
            sets: [{ setType: 'warmup', weightKg: 40, reps: 5 }, w(30, 5), w(10, 20)],
          },
          { exerciseId: 'row', sets: [w(15, 12)] },
        ],
      },
    ]);
    expect(series[0]).toEqual({
      exerciseId: 'squat',
      points: [
        { localDate: '2026-12-21', e1rmKg: 27.9 },
        { localDate: '2026-12-24', e1rmKg: 35 },
      ],
      firstKg: 27.9,
      bestKg: 35,
      lastKg: 35,
      changeKg: 7.1,
      changePct: 25.4, // 7.1 / 27.9
    });
    expect(series[1]).toMatchObject({ exerciseId: 'row', changeKg: null, changePct: null }); // 15 × 1.4 = 21
    expect(series[1]?.lastKg).toBe(21);
    expect(
      setsPerMuscle([{ muscleSets: { quads: 3, glutes: 1.5 } }, { muscleSets: { quads: 2.5 } }]),
    ).toEqual({
      quads: 5.5,
      glutes: 1.5,
    });
  });

  it('an archived plan without a successor stops at its end date', () => {
    expect(
      scheduledDates(
        [{ startLocalDate: '2026-12-21', weekdays: [1, 3, 5], endLocalDate: '2026-12-23' }],
        '2026-12-01',
        '2026-12-31',
      ),
    ).toEqual(['2026-12-21', '2026-12-23']);
  });
});

describe('PDF font runs', () => {
  it('splits Latin letters from Devanagari; digits and punctuation join the current run', () => {
    expect(fontRuns('वज़न 68.5 kg (RPE 8)')).toEqual([
      { latin: false, text: 'वज़न 68.5 ' },
      { latin: true, text: 'kg (RPE 8)' },
    ]);
    expect(fontRuns('10,000 कदम')).toEqual([{ latin: false, text: '10,000 कदम' }]);
  });
});
