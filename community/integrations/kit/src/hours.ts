/**
 * Opening hours and local time in a business's time zone, with nothing but `Intl`, for the order/1 and table/1
 * DRAFT contracts: many systems give no hours (or local wall-clock times and no zone), so a business types its
 * pickup hours when it connects and names its zone. The same functions as the Tilby reference adapter's own
 * restaurants/tilby/src/time.ts, shared here for every adapter that needs them (retail/shopify, retail/woocommerce).
 */
import { WEEKDAYS, hhmm, localParts, validZone, zonedToUtc, type Weekday } from "./zone.ts";

// Local time is zone.ts's, shared by every contract; these are the names hours.ts first gave it.
export { hhmm, validZone };
export const DAYS = WEEKDAYS;
export type Day = Weekday;

/** An instant as the business reads it: its date, minutes since local midnight and weekday. */
export const local = (ms: number, timeZone: string) => localParts(ms, timeZone);

/** The instant of a local date and time (minutes since midnight). In a DST gap the time an hour later; in the repeated hour, the first. */
export const toUtc = (date: string, minutes: number, timeZone: string): number => zonedToUtc(date, minutes, timeZone);

/** Weekday of a YYYY-MM-DD date. */
export const weekday = (date: string): Day => DAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];

/** Opening periods per weekday, minutes since local midnight; `close` may be 1440. */
export type Hours = Partial<Record<Day, [number, number][]>>;

const TIME = /^(\d{1,2}):(\d{2})$/;
const toMin = (s: string) => {
  const m = TIME.exec(s);
  const v = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  return m && Number(m[2]) < 60 && v <= 1440 ? v : NaN;
};

/**
 * Pickup hours as a business writes them: `mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30`. Days are mon to
 * sun, a range or a single day; then one or more periods. Null when the text cannot be read.
 */
export function parseHours(text: string): Hours | null {
  const out: Hours = {};
  const order: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  for (const part of text.toLowerCase().split(";").map((s) => s.trim()).filter(Boolean)) {
    const [days, ...periods] = part.split(/\s+/);
    const [a, b] = days.split("-");
    const i = order.indexOf(a as Day);
    const j = b === undefined ? i : order.indexOf(b as Day);
    if (i < 0 || j < 0 || j < i || !periods.length) return null;
    const spans: [number, number][] = [];
    for (const p of periods) {
      const [o, c] = p.split("-").map(toMin);
      if (Number.isNaN(o) || Number.isNaN(c) || c <= o) return null;
      spans.push([o, c]);
    }
    for (let d = i; d <= j; d++) out[order[d]] = [...(out[order[d]] ?? []), ...spans];
  }
  return Object.keys(out).length ? out : null;
}

/** True when the instant falls in one of the periods, in the business's time zone. */
export function isOpen(hours: Hours, ms: number, timeZone: string): boolean {
  const p = localParts(ms, timeZone);
  return (hours[p.day] ?? []).some(([o, c]) => p.minutes >= o && p.minutes < c);
}
