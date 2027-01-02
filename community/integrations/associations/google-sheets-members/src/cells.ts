/**
 * What a cell means. The adapter reads cells as they are held (UNFORMATTED_VALUE, dates as SERIAL_NUMBER): a tick is
 * `true`, a date is the number of days since 30 December 1899 in the spreadsheet's own time zone, and what a cell
 * shows in the owner's language or format does not matter. Only member numbers are read as shown (google.ts).
 */
import { cap, hhmm, localParts, plain, validZone, zonedToUtc } from "../../../kit/src/index.ts";

/** A heading, for comparing: case, spaces and punctuation aside, letters and digits of any script kept. */
export const headingKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();

/** 0 is A, 25 is Z, 26 is AA. */
export const column = (i: number): string => (i < 26 ? "" : column(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));

/** A tab in A1 notation: always quoted, a quote inside doubled. */
export const quoted = (title: string) => `'${title.replace(/'/g, "''")}'`;

/** What a broken formula leaves in a cell. */
const BROKEN = /^#(N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!|ERROR!)/;

/** A cell as one line of plain text; a number as its digits. A tick, an error or an empty cell is "". */
export const textOf = (v: unknown, max: number): string => (typeof v === "string" ? (BROKEN.test(v) ? "" : plain(v, max)) : typeof v === "number" && Number.isFinite(v) ? cap(String(v), max) : "");

const EPOCH = Date.UTC(1899, 11, 30);
const DAY = 86_400_000;
/** 1990 to 2100: a number outside it is an amount or a year typed on its own, not a date. */
const FIRST = 32_874;
const LAST = 73_051;
const isoDate = (days: number) => new Date(EPOCH + days * DAY).toISOString().slice(0, 10);

/** The date and minute of day a cell holds. As text only `2027-06-30` and `2027-06-30 18:00`: 06/07/2027 is two dates. */
function whenOf(v: unknown): { date: string; minutes: number } | undefined {
  if (typeof v === "number" && v >= FIRST && v < LAST) {
    const minutes = Math.round(v * 1440);
    return { date: isoDate(Math.floor(minutes / 1440)), minutes: minutes % 1440 };
  }
  const m = typeof v === "string" ? /^\s*(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}):(\d{2})(?::00)?)?\s*$/.exec(v) : null;
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}T00:00:00Z`);
  const minutes = m[2] ? Number(m[2]) * 60 + Number(m[3]) : 0;
  // 2027-02-30 parses as 2 March in some places: only a date that reads back as itself is one.
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === m[1] && minutes < 1440 && Number(m[3] ?? 0) < 60 ? { date: m[1], minutes } : undefined;
}

/** A date cell, or a date and time's date. Undefined for anything else: nothing is guessed. */
export const dateOf = (v: unknown): string | undefined => whenOf(v)?.date;

/** The spreadsheet's time zone as the contract's IANA name, or "" when it is none. Google also has zones of its own, GMT-07:00. */
export function zoneOf(zone: string): string {
  if (validZone(zone)) return zone;
  // Etc/GMT+7 is seven hours behind GMT: the sign is the other way round there.
  const m = /^GMT([+-])(\d{2}):00$/.exec(zone);
  const name = m ? `Etc/GMT${m[1] === "-" ? "+" : "-"}${Number(m[2])}` : "";
  return validZone(name) ? name : "";
}

/** A moment as track/1 wants it: a date-time with its offset in `zone`, or the date alone when the cell has no time or the zone is not known. */
export function momentOf(v: unknown, zone: string): string | undefined {
  const w = whenOf(v);
  if (!w) return undefined;
  if (!w.minutes || !validZone(zone)) return w.date;
  const ms = zonedToUtc(w.date, w.minutes, zone);
  const local = localParts(ms, zone);
  const offset = Math.round((Date.parse(`${local.date}T00:00:00Z`) + local.minutes * 60_000 - ms) / 60_000);
  return `${local.date}T${hhmm(local.minutes)}:00${offset < 0 ? "-" : "+"}${hhmm(Math.abs(offset))}`;
}

/** A moment as the serial number a cell holds, in `zone`. */
export function serialNow(ms: number, zone: string): number {
  const p = localParts(ms, validZone(zone) ? zone : "UTC");
  return (Date.parse(`${p.date}T00:00:00Z`) - EPOCH) / DAY + p.minutes / 1440;
}

/** Today in `zone`, as a date. */
export const today = (ms: number, zone: string) => localParts(ms, validZone(zone) ? zone : "UTC").date;

/** A website cell as a link: http or https, no user or password; a bare host gets https. "" for anything else. */
export function websiteOf(text: string): string {
  const full = /^https?:\/\//i.test(text) ? text : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(text) ? `https://${text}` : "";
  try {
    const u = new URL(full);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? cap(u.toString(), 300) : "";
  } catch {
    return "";
  }
}

/** A member number for comparing: as shown, digits of any script as 0-9, without the comma a number format puts in. */
export const numberKey = (shown: string) => {
  const s = shown
    .normalize("NFKC")
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (d) => String((d.charCodeAt(0) & 0xf) % 10))
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  return /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s;
};

export const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
