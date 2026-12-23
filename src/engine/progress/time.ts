/**
 * Local clock arithmetic for reminders and quiet hours. Pure: callers pass the instant.
 */
import { localDateIn, weekdayOf } from '../workout/session.js';

export interface LocalTime {
  localDate: string;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  hour: number;
  minute: number;
  /** Minutes since local midnight. */
  minuteOfDay: number;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" → minutes since midnight. */
export function minutesOf(hhmm: string): number {
  const m = HHMM.exec(hhmm);
  if (!m) throw new RangeError(`not a time: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

const TIME_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
function timeFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = TIME_FORMATTERS.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    TIME_FORMATTERS.set(timeZone, f);
  }
  return f;
}

export function localTimeIn(timeZone: string, at: Date): LocalTime {
  const parts = timeFormatter(timeZone).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const localDate = localDateIn(timeZone, at);
  return {
    localDate,
    weekday: weekdayOf(localDate),
    hour,
    minute,
    minuteOfDay: hour * 60 + minute,
  };
}

/** Whether a local minute-of-day falls in quiet hours; the window may wrap midnight (22:00–07:00). */
export function inQuietHours(minuteOfDay: number, quiet: { start: string; end: string }): boolean {
  const s = minutesOf(quiet.start);
  const e = minutesOf(quiet.end);
  if (s === e) return false;
  return s < e ? minuteOfDay >= s && minuteOfDay < e : minuteOfDay >= s || minuteOfDay < e;
}

/**
 * Whether a reminder set for `hhmm` falls in the window (now − windowMinutes, now]: the job runs
 * every `windowMinutes`, so each reminder time is matched by exactly one run (de-dup keys guard
 * against a run happening twice).
 */
export function dueWithin(hhmm: string, now: LocalTime, windowMinutes: number): boolean {
  const late = (now.minuteOfDay - minutesOf(hhmm) + 1440) % 1440;
  return late < windowMinutes;
}
