/** UTC quota windows. Keys name the window; `resetAt` is when the next one starts. */
export type QuotaPeriod = 'day' | 'week' | 'month';

export interface Window {
  key: string;
  resetAt: Date;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

export function windowOf(period: QuotaPeriod, now: Date): Window {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  if (period === 'day') {
    return { key: iso(now), resetAt: new Date(Date.UTC(y, m, d + 1)) };
  }
  if (period === 'week') {
    // Weeks start on Monday (UTC).
    const sinceMonday = (now.getUTCDay() + 6) % 7;
    const monday = new Date(Date.UTC(y, m, d - sinceMonday));
    return { key: `w${iso(monday)}`, resetAt: new Date(Date.UTC(y, m, d - sinceMonday + 7)) };
  }
  return {
    key: `m${String(y)}-${String(m + 1).padStart(2, '0')}`,
    resetAt: new Date(Date.UTC(y, m + 1, 1)),
  };
}

/** Counter keys outlive their window by a day, so a late read never sees a fresh zero. */
export const expiryFor = (w: Window) => new Date(w.resetAt.getTime() + 86_400_000);
