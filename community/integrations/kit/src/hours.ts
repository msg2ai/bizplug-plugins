/**
 * Opening hours and local time in a business's time zone, with nothing but `Intl`, for the order/1 and table/1
 * DRAFT contracts: many systems give no hours (or local wall-clock times and no zone), so a business types its
 * pickup hours when it connects and names its zone. The same functions as the Tilby reference adapter's own
 * restaurants/tilby/src/time.ts, shared here for every adapter that needs them (retail/shopify, retail/woocommerce).
 */
export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Day = (typeof DAYS)[number];

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
    formatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), seconds: Number(p.second), day: p.weekday.slice(0, 3).toLowerCase() as Day };
}

/** True for a time zone this runtime knows (Europe/Rome). */
export function validZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$|^UTC$/.test(timeZone);
  } catch {
    return false;
  }
}

/** An instant as the business reads it: its date, minutes since local midnight and weekday. */
export const local = (ms: number, timeZone: string) => parts(ms, timeZone);

/** The instant of a local date and time (minutes since midnight). In a DST gap, the time an hour later. */
export function toUtc(date: string, minutes: number, timeZone: string): number {
  const wall = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  let guess = wall;
  // Two passes find the offset at that moment, also across a DST change.
  for (let i = 0; i < 2; i++) {
    const p = parts(guess, timeZone);
    const seen = Date.parse(`${p.date}T00:00:00Z`) + p.minutes * 60_000 + p.seconds * 1000;
    guess += wall - seen;
  }
  return guess;
}

/** HH:MM of minutes since midnight. */
export const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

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
  const p = parts(ms, timeZone);
  return (hours[p.day] ?? []).some(([o, c]) => p.minutes >= o && p.minutes < c);
}
