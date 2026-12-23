import { AI_QUOTAS, type AiTier } from '../../ai/quota.js';

/**
 * Subscription plans (Phase 9). Prices are in paise and include GST; the same plan ids are used
 * by every store. Razorpay plan ids are created by `npm run billing:razorpay:plans` and kept in
 * system_config (they differ between test and live mode), never in code.
 */
export const PLAN_IDS = ['premium_monthly', 'premium_yearly'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface PlanDefinition {
  id: PlanId;
  /** Billing period. */
  period: 'monthly' | 'yearly';
  /** Price in paise (₹1 = 100 paise), GST included. */
  amountPaise: number;
  currency: 'INR';
  name: { en: string; hi: string };
  /** Google Play: one subscription product with a base plan per period. */
  play: { productId: string; basePlanId: string };
  /** Razorpay plan "notes.nutrix_plan_id" used to find the plan created for it. */
  razorpay: { period: 'monthly' | 'yearly'; interval: 1; totalCount: number };
}

export const PLAY_PRODUCT_ID = 'nutrix_premium';

export const PLANS: Record<PlanId, PlanDefinition> = {
  premium_monthly: {
    id: 'premium_monthly',
    period: 'monthly',
    amountPaise: 2_900,
    currency: 'INR',
    name: { en: 'Premium · monthly', hi: 'प्रीमियम · मासिक' },
    play: { productId: PLAY_PRODUCT_ID, basePlanId: 'monthly' },
    // Razorpay needs a number of billing cycles; 10 years is effectively "until cancelled".
    razorpay: { period: 'monthly', interval: 1, totalCount: 120 },
  },
  premium_yearly: {
    id: 'premium_yearly',
    period: 'yearly',
    amountPaise: 24_900,
    currency: 'INR',
    name: { en: 'Premium · yearly', hi: 'प्रीमियम · वार्षिक' },
    play: { productId: PLAY_PRODUCT_ID, basePlanId: 'yearly' },
    razorpay: { period: 'yearly', interval: 1, totalCount: 10 },
  },
};

export const isPlanId = (v: unknown): v is PlanId => PLAN_IDS.includes(v as PlanId);

/** Finds our plan for a Play product + base plan. */
export function planForPlay(productId: string, basePlanId: string | undefined): PlanId | null {
  const plan = Object.values(PLANS).find(
    (p) => p.play.productId === productId && p.play.basePlanId === basePlanId,
  );
  if (plan) return plan.id;
  // Older Play purchases may not report the base plan: the product alone means monthly.
  return productId === PLAY_PRODUCT_ID ? 'premium_monthly' : null;
}

/** Days of continued access after a failed Razorpay renewal while it is retried. */
export const RAZORPAY_GRACE_DAYS = 3;

export interface TierFeatures {
  adFree: boolean;
  aiCoachDailyMessages: number;
  aiCoachMonthlyMessages: number | null;
  aiMealPlansPerWeek: number;
  aiWorkoutPlansPerWeek: number;
  weeklyAiAnalysis: boolean;
}

const limitOf = (tier: AiTier, feature: keyof (typeof AI_QUOTAS)['free'], period: string) =>
  AI_QUOTAS[tier][feature].find((r) => r.period === period)?.limit ?? null;

/** What each tier includes. AI limits come from the quota table, so they can't drift apart. */
export function featuresFor(tier: AiTier): TierFeatures {
  return {
    adFree: tier === 'premium',
    aiCoachDailyMessages: limitOf(tier, 'coach_chat', 'day') ?? 0,
    aiCoachMonthlyMessages: limitOf(tier, 'coach_chat', 'month'),
    aiMealPlansPerWeek: limitOf(tier, 'meal_plan', 'week') ?? 0,
    aiWorkoutPlansPerWeek: limitOf(tier, 'workout_plan', 'week') ?? 0,
    weeklyAiAnalysis: tier === 'premium',
  };
}

/**
 * What Premium adds, for the plans endpoint and paywalls. Honest about the AI coach: it is part of
 * Premium only once it is switched on (`available: false` until then).
 */
export function premiumBenefits(aiEnabled: boolean) {
  const premium = featuresFor('premium');
  return [
    {
      key: 'ad_free',
      available: true,
      en: 'No ads anywhere',
      hi: 'कहीं कोई विज्ञापन नहीं',
    },
    {
      key: 'ai_coach',
      available: aiEnabled,
      en: `AI coach: up to ${premium.aiCoachDailyMessages} messages a day`,
      hi: `AI कोच: रोज़ ${premium.aiCoachDailyMessages} संदेश तक`,
    },
    {
      key: 'ai_plans',
      available: aiEnabled,
      en: `AI meal plans: up to ${premium.aiMealPlansPerWeek} a week`,
      hi: `AI भोजन प्लान: हफ़्ते में ${premium.aiMealPlansPerWeek} तक`,
    },
    {
      key: 'weekly_ai_analysis',
      available: aiEnabled,
      en: 'A weekly AI analysis of your progress',
      hi: 'आपकी प्रगति का साप्ताहिक AI विश्लेषण',
    },
    {
      key: 'support_development',
      available: true,
      en: 'Supports an independent Indian fitness app',
      hi: 'एक स्वतंत्र भारतीय फ़िटनेस ऐप को सहयोग',
    },
  ];
}
