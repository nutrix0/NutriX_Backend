/**
 * Badge rules. Each badge is "metric ≥ threshold"; the evaluator returns badges newly earned.
 * Definitions live in content/achievements.json; this file only knows the metrics.
 */
export const ACHIEVEMENT_METRICS = [
  'workouts_completed',
  'personal_records',
  'workout_streak_longest',
  'logging_streak_longest',
  'water_streak_longest',
  'food_log_days',
  'weigh_ins',
  'sleep_logs',
  'max_daily_steps',
  'total_volume_kg',
] as const;
export type AchievementMetric = (typeof ACHIEVEMENT_METRICS)[number];
export type AchievementStats = Record<AchievementMetric, number>;

export interface AchievementRule {
  code: string;
  metric: AchievementMetric;
  threshold: number;
}

/** Codes whose rule is met and that the user doesn't have yet, in definition order. */
export function newlyEarned(
  rules: readonly AchievementRule[],
  stats: AchievementStats,
  earned: ReadonlySet<string>,
): string[] {
  return rules
    .filter((r) => !earned.has(r.code) && stats[r.metric] >= r.threshold)
    .map((r) => r.code);
}

/** Progress towards a badge, 0–1. */
export const progressTowards = (rule: AchievementRule, stats: AchievementStats) =>
  Math.max(0, Math.min(1, rule.threshold > 0 ? stats[rule.metric] / rule.threshold : 1));
