/**
 * Mindbody session types as appt/1 services, and its availabilities as open times (README: How Mindbody maps to
 * appt/1). Pure functions.
 */
import { addDays, cap, hhmm, isoSeconds, localParts, plain, zonedToUtc, type ApptMethod } from "../../../kit/src/index.ts";
import type { MbAvailability, MbLocation, MbSessionType, MbStaff } from "./mindbody.ts";

const LOCAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

/**
 * A Mindbody date-time as an instant. Mindbody writes the site's local time without an offset
 * ("2027-03-29T09:00:00"); one that carries an offset or Z is read as written. A local time the clocks skip is NaN.
 */
export function parseLocal(v: unknown, timeZone: string): number {
  if (typeof v !== "string") return NaN;
  if (/(Z|[+-]\d{2}:\d{2})$/.test(v)) return Date.parse(v);
  const m = LOCAL.exec(v);
  if (!m) return NaN;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  const at = zonedToUtc(m[1], minutes, timeZone) + Number(m[4] ?? 0) * 1000;
  return localParts(at, timeZone).minutes === minutes ? at : NaN;
}

/** An instant as the site's local date-time, as Mindbody reads one ("2027-03-29T09:00:00"). */
export function toLocal(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${p.date}T${hhmm(p.minutes)}:${String(p.seconds).padStart(2, "0")}`;
}

/** The session types a connection offers: appointment types only, among the chosen ones when the business chose. */
export const offered = (types: MbSessionType[], only?: number[]) =>
  types.filter((t) => t.Type === "Appointment" && typeof t.DefaultTimeLength === "number" && t.DefaultTimeLength >= 5 && t.DefaultTimeLength <= 720 && (!only || only.includes(t.Id)));

export const methodsOf = (requests: boolean): ApptMethod[] => (requests ? ["host_confirms"] : ["instant"]);

/** One session type as an appt/1 service (§5). Mindbody prices a session type through pricing options, not on it: no price. */
export function serviceOf(t: MbSessionType, requests: boolean) {
  const description = plain(t.OnlineDescription, 1000);
  const category = plain(t.Category, 60);
  return {
    id: String(t.Id),
    name: plain(t.Name, 120) || `Session type ${t.Id}`,
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
    duration_minutes: t.DefaultTimeLength as number,
    price: null,
    bookable_online: true,
    methods: methodsOf(requests),
  };
}

/** A staff member as the name clients see: the display name, else the name Mindbody gives, else first and last. */
export const staffName = (s: MbStaff) => cap((s.DisplayName || s.Name || [s.FirstName, s.LastName].filter(Boolean).join(" ") || `Staff ${s.Id}`).trim(), 120);

/** Minutes after midnight of the start times ActiveSessionTimes gives ("09:15:00", or a date-time whose date is ignored). */
export function startMinutes(times: string[]): Set<number> {
  const out = new Set<number>();
  for (const t of times) {
    const m = /(?:T|^)(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*([AaPp][Mm]))?/.exec(t.trim());
    if (!m) continue;
    let h = Number(m[1]);
    if (m[3]) h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
    if (h < 24 && Number(m[2]) < 60) out.add(h * 60 + Number(m[2]));
  }
  return out;
}

export type Slot = {
  start: string;
  end: string;
  date: string;
  local_time: string;
  methods: ApptMethod[];
  /** Staff whose names the business shows. */
  staff_ids?: string[];
};
/** A slot and every staff member free then, masked ones included: whom an appointment can be booked with. */
export type OpenTime = { slot: Slot; at: number; length: number; staff: { id: string; name: string | null }[] };

/**
 * The open start times inside Mindbody's availabilities, from `from` to `to` (instants), read in `timeZone`. An
 * availability is a staff member's free window (StartDateTime to EndDateTime, the last start at
 * BookableEndDateTime); a start is one of the business's start times (`starts`), or, when Mindbody gave none, every
 * session length from the window's start. A start is kept when the whole session fits and it is after `now`.
 */
export function openTimes(o: { items: MbAvailability[]; type: MbSessionType; location: number; siteZone: string; timeZone: string; from: number; to: number; now: number; starts: Set<number>; methods: ApptMethod[] }): OpenTime[] {
  const byStart = new Map<string, OpenTime>();
  for (const a of o.items) {
    if (a.SessionType && a.SessionType.Id !== o.type.Id) continue;
    if (a.Location && typeof a.Location.Id === "number" && a.Location.Id !== o.location) continue;
    if (!a.Staff || typeof a.Staff.Id !== "number") continue;
    const ws = parseLocal(a.StartDateTime, o.siteZone);
    const we = parseLocal(a.EndDateTime, o.siteZone);
    if (Number.isNaN(ws) || Number.isNaN(we) || we <= ws) continue;
    const length = (typeof a.SessionType?.StaffTimeLength === "number" && a.SessionType.StaffTimeLength >= 5 ? a.SessionType.StaffTimeLength : (o.type.DefaultTimeLength as number)) * 60_000;
    const lastStart = Math.min(Number.isNaN(parseLocal(a.BookableEndDateTime, o.siteZone)) ? we - length : parseLocal(a.BookableEndDateTime, o.siteZone), we - length);
    const candidates: number[] = [];
    if (o.starts.size) {
      for (let day = localParts(ws, o.siteZone).date; day <= localParts(lastStart, o.siteZone).date; day = addDays(day, 1)) {
        for (const m of o.starts) {
          const at = zonedToUtc(day, m, o.siteZone);
          if (localParts(at, o.siteZone).minutes === m) candidates.push(at);
        }
      }
    } else {
      for (let at = ws; at <= lastStart; at += length) candidates.push(at);
    }
    for (const at of candidates) {
      if (at < ws || at > lastStart || at < o.from || at >= o.to || at <= o.now) continue;
      const key = `${at}|${length}`;
      const p = localParts(at, o.timeZone);
      const hit = byStart.get(key) ?? { at, length, staff: [], slot: { start: isoSeconds(at), end: isoSeconds(at + length), date: p.date, local_time: hhmm(p.minutes), methods: o.methods } };
      const id = String(a.Staff.Id);
      if (!hit.staff.some((s) => s.id === id)) hit.staff.push({ id, name: a.IsMasked ? null : staffName(a.Staff) });
      byStart.set(key, hit);
    }
  }
  const out = [...byStart.values()].sort((x, y) => x.at - y.at || x.length - y.length);
  for (const t of out) {
    const shown = t.staff.filter((s) => s.name !== null).map((s) => s.id);
    if (shown.length) t.slot.staff_ids = shown;
  }
  return out;
}

/** The location as appt/1 gives it (§4). */
export function addressOf(l: MbLocation, country?: string) {
  const a = {
    ...(plain(l.Address, 200) ? { line1: plain(l.Address, 200) } : {}),
    ...(plain(l.Address2, 200) ? { line2: plain(l.Address2, 200) } : {}),
    ...(plain(l.City, 100) ? { city: plain(l.City, 100) } : {}),
    ...(plain(l.PostalCode, 20) ? { postal_code: plain(l.PostalCode, 20) } : {}),
    ...(country && /^[A-Z]{2}$/.test(country) ? { country } : {}),
  };
  return Object.keys(a).length ? a : null;
}
