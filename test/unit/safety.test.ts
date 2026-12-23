import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assessSafety,
  CONDITIONS,
  CONSTRAINT_TAGS,
  INJURY_AREAS,
  MEDICATION_CATEGORIES,
  PREGNANCY_STATUS,
  READINESS_IDS,
  SAFETY_RULES,
  type SafetyAnswers,
} from '../../src/engine/index.js';
import { READINESS_QUESTIONS } from '../../src/modules/health/health.questionnaire.js';
import { renderSafetyRulesDoc } from '../../src/modules/health/safety-doc.js';

const noReadiness = Object.fromEntries(READINESS_IDS.map((id) => [id, false])) as Record<
  (typeof READINESS_IDS)[number],
  boolean
>;

const healthy: SafetyAnswers = {
  readiness: noReadiness,
  conditions: [],
  medications: [],
  injuries: [],
  pregnancy: 'none',
};

const answers = (over: Partial<SafetyAnswers>): SafetyAnswers => ({ ...healthy, ...over });

describe('assessSafety', () => {
  it('rates a user with no flags as low risk', () => {
    expect(assessSafety(healthy)).toEqual({
      riskLevel: 'low',
      requiresClearance: false,
      constraintTags: [],
      referrals: [],
      ruleIds: [],
      assessorVersion: '1.0.0',
    });
  });

  it('requires clearance for chest pain and keeps intensity low until cleared', () => {
    const before = assessSafety(answers({ readiness: { ...noReadiness, chest_pain: true } }));
    expect(before).toMatchObject({ riskLevel: 'high', requiresClearance: true });
    expect(before.constraintTags).toEqual(
      expect.arrayContaining(['intensity_low_only', 'mild_deficit_only']),
    );
    expect(before.referrals).toEqual(['doctor']);

    const after = assessSafety(
      answers({ readiness: { ...noReadiness, chest_pain: true }, doctorClearance: true }),
    );
    expect(after).toMatchObject({ riskLevel: 'high', requiresClearance: false });
    expect(after.constraintTags).not.toContain('intensity_low_only');
    expect(after.constraintTags).toContain('intensity_moderate_max');
  });

  it('removes deficits and hides calories for eating-disorder history', () => {
    const a = assessSafety(answers({ conditions: ['eating_disorder_history'] }));
    expect(a.riskLevel).toBe('high');
    expect(a.constraintTags).toEqual(['hide_calorie_numbers', 'no_deficit']);
    expect(a.referrals).toEqual(['mental_health']);
  });

  it('handles pregnancy and postpartum', () => {
    for (const pregnancy of ['pregnant', 'postpartum_under_6m'] as const) {
      const a = assessSafety(answers({ pregnancy }));
      expect(a.riskLevel).toBe('high');
      expect(a.constraintTags).toEqual(
        expect.arrayContaining(['no_deficit', 'no_ai_training_plan', 'pregnancy_safe_only']),
      );
      expect(a.referrals).toEqual(['obstetrician']);
    }
    expect(assessSafety(answers({ pregnancy: 'trying' })).riskLevel).toBe('low');
  });

  it('treats insulin like type 1 diabetes', () => {
    const a = assessSafety(answers({ medications: ['insulin'] }));
    expect(a.riskLevel).toBe('high');
    expect(a.constraintTags).toEqual(['hypoglycaemia_caution', 'no_deficit', 'no_fasting']);
  });

  it('gives moderate risk and guidance-only for metabolic conditions', () => {
    const a = assessSafety(answers({ conditions: ['pcos', 'thyroid_hypo'] }));
    expect(a).toMatchObject({ riskLevel: 'moderate', constraintTags: [], referrals: ['doctor'] });
  });

  it('maps current injuries to movement restrictions and ignores healed ones', () => {
    const a = assessSafety(
      answers({
        injuries: [
          { area: 'knee', current: true },
          { area: 'shoulder', current: false },
        ],
      }),
    );
    expect(a.riskLevel).toBe('moderate');
    expect(a.constraintTags).toEqual([
      'no_deep_loaded_knee_flexion',
      'no_high_impact',
      'no_jumping',
    ]);
  });

  it('combines rules: highest risk wins, tags and referrals are merged and sorted', () => {
    const a = assessSafety(
      answers({
        conditions: ['hypertension', 'kidney_disease'],
        medications: ['blood_pressure'],
        injuries: [{ area: 'lower_back', current: true }],
        readiness: { ...noReadiness, dizziness: true },
      }),
    );
    expect(a.riskLevel).toBe('high');
    expect(a.requiresClearance).toBe(true);
    expect(a.constraintTags).toEqual([...a.constraintTags].sort());
    expect(new Set(a.constraintTags).size).toBe(a.constraintTags.length);
    expect(a.constraintTags).toEqual(
      expect.arrayContaining([
        'no_valsalva_max',
        'protein_rda_only',
        'heart_rate_targets_unreliable',
        'no_heavy_spinal_loading',
        'fall_risk_caution',
      ]),
    );
  });

  it('only emits known tags, and never assesses an answer set below the strictest matching rule', async () => {
    const answersArb: fc.Arbitrary<SafetyAnswers> = fc.record({
      readiness: fc.record(
        Object.fromEntries(READINESS_IDS.map((id) => [id, fc.boolean()])) as Record<
          (typeof READINESS_IDS)[number],
          fc.Arbitrary<boolean>
        >,
      ),
      conditions: fc.subarray([...CONDITIONS]),
      medications: fc.subarray([...MEDICATION_CATEGORIES]),
      injuries: fc.array(
        fc.record({ area: fc.constantFrom(...INJURY_AREAS), current: fc.boolean() }),
        { maxLength: 4 },
      ),
      pregnancy: fc.constantFrom(...PREGNANCY_STATUS),
      doctorClearance: fc.option(fc.boolean(), { nil: undefined }),
    });
    const order = { low: 0, moderate: 1, high: 2 } as const;
    await fc.assert(
      fc.property(answersArb, (a) => {
        const result = assessSafety(a);
        for (const tag of result.constraintTags) expect(CONSTRAINT_TAGS).toContain(tag);
        for (const rule of SAFETY_RULES.filter((r) => r.applies(a))) {
          expect(order[result.riskLevel]).toBeGreaterThanOrEqual(order[rule.risk]);
          for (const tag of rule.tags) expect(result.constraintTags).toContain(tag);
        }
        if (result.requiresClearance) expect(result.constraintTags).toContain('intensity_low_only');
      }),
      { numRuns: 2000 },
    );
  });

  it('has unique rule ids and a question for every readiness id', () => {
    const ids = SAFETY_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(READINESS_QUESTIONS.map((q) => q.id).sort()).toEqual([...READINESS_IDS].sort());
  });
});

describe('docs/safety-rules.md', () => {
  it('is up to date with the code (run `npm run docs:safety`)', () => {
    expect(readFileSync('docs/safety-rules.md', 'utf8')).toBe(renderSafetyRulesDoc());
  });
});
