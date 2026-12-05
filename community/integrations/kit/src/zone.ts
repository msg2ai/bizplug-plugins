/**
 * Local time in a business's time zone with nothing but `Intl`, for the contracts whose answers carry a local time
 * beside the UTC one (appt/1, activity/1, rental/1, table/1). Every booking system stores instants; a customer asks
 * for "Tuesday at 9". These turn one into the other, across daylight-saving changes, the same way in every adapter:
 * in a spring-forward gap the instant an hour later, in the repeated hour of a fall-back night the first of the two.
 */
import { dayNumber } from "./stay.ts";

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
    if (formatters.size > 500) formatters.clear();
    formatters.set(timeZone, f);
  }
  return f;
}

/** True for an IANA time zone this runtime knows (Europe/Rome, America/New_York, UTC). */
export function validZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || timeZone.length > 64 || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$|^UTC$/.test(timeZone)) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** An instant as it reads in `timeZone`: its date (YYYY-MM-DD), minutes since local midnight, and weekday. */
export function localParts(ms: number, timeZone: string): { date: string; minutes: number; seconds: number; day: Weekday } {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), seconds: Number(p.second), day: p.weekday.slice(0, 3).toLowerCase() as Weekday };
}

/** The UTC instant whose wall clock in `timeZone` reads `wall` (a local date and time written as if it were UTC). */
function wallToUtc(wall: number, timeZone: string): number {
  const wallOf = (p: { date: string; minutes: number; seconds: number }) => Date.parse(`${p.date}T00:00:00Z`) + p.minutes * 60_000 + p.seconds * 1000;
  let guess = wall;
  // Two passes find the offset at that moment, also across a change.
  for (let i = 0; i < 2; i++) guess += wall - wallOf(localParts(guess, timeZone));
  // In the repeated hour both offsets fit: the earlier instant is the first time the clock shows it.
  const earlier = guess - 3_600_000;
  return wallOf(localParts(earlier, timeZone)) === wall ? earlier : guess;
}

/**
 * The instant of a local date and time (minutes since midnight) in `timeZone`. In a spring-forward gap (02:30 on the
 * night clocks jump from 02:00 to 03:00) it is the instant an hour later; in the repeated hour of a fall-back night,
 * the first of the two.
 */
export function zonedToUtc(date: string, minutes: number, timeZone: string): number {
  return wallToUtc(Date.parse(`${date}T00:00:00Z`) + minutes * 60_000, timeZone);
}

/**
 * The same as `zonedToUtc` for a written local time: `zonedTime("2027-03-12T09:30", zone)` or
 * `zonedTime("2027-03-12", "09:30", zone)` (seconds optional). NaN when the date is not a calendar date or the time
 * cannot be read.
 */
export function zonedTime(local: string, timeZone: string): number;
export function zonedTime(date: string, time: string, timeZone: string): number;
export function zonedTime(a: string, b: string, c?: string): number {
  let date = a, time = b, timeZone = c;
  if (c === undefined) {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)$/.exec(a);
    if (!m) return NaN;
    [date, time, timeZone] = [m[1], m[2], b];
  }
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time);
  const d = dayNumber(date);
  if (!t || Number.isNaN(d) || Number(t[1]) > 24 || Number(t[2]) > 59 || Number(t[3] ?? 0) > 59) return NaN;
  return wallToUtc(Date.parse(`${date}T00:00:00Z`) + (Number(t[1]) * 60 + Number(t[2])) * 60_000 + Number(t[3] ?? 0) * 1000, timeZone!);
}

/** An instant as a location reads it: `2027-03-12T09:30` in its time zone. */
export const localDateTime = (ms: number, timeZone: string) => {
  const p = localParts(ms, timeZone);
  return `${p.date}T${hhmm(p.minutes)}`;
};

/** An instant as the business reads it: its local date and "HH:MM". */
export function localTime(ms: number, timeZone: string): { date: string; time: string } {
  const p = localParts(ms, timeZone);
  return { date: p.date, time: hhmm(p.minutes) };
}

/** `validZone` under the names rental.ts and activity.ts first gave it. */
export const validTimeZone = validZone;
export const isTimeZone = validZone;

/** The UTC instants a local day starts and ends at: 24 hours, or 23 or 25 on the nights the clocks change. */
export function localDay(date: string, timeZone: string): { start: number; end: number } {
  return { start: zonedToUtc(date, 0, timeZone), end: zonedToUtc(addDays(date, 1), 0, timeZone) };
}

/** HH:MM of minutes since midnight. */
export const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** A YYYY-MM-DD date `n` days later (or earlier). */
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
