/**
 * Zoho Bookings services, staff, times and appointments as appt/1's (README: How Zoho Bookings maps to appt/1).
 * Pure functions.
 */
import { plain, toMinor, validZone, zonedToUtc, localParts, type ApptState } from "../../../kit/src/index.ts";
import type { ZohoAppointment, ZohoService, ZohoStaff } from "./zoho.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** "2027-03-29" as Zoho writes a date: "29-Mar-2027" (dd-MMM-yyyy). */
export const zohoDate = (date: string) => `${date.slice(8, 10)}-${MONTHS[Number(date.slice(5, 7)) - 1]}-${date.slice(0, 4)}`;

/** An instant as Zoho writes a local date-time in `timeZone`: "29-Mar-2027 09:00:00" (dd-MMM-yyyy HH:mm:ss). */
export function zohoDateTime(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${zohoDate(p.date)} ${pad(Math.floor(p.minutes / 60))}:${pad(p.minutes % 60)}:${pad(p.seconds)}`;
}

/** "29-Mar-2027 09:00:00" (or "29-Mar-2027 09:00") read in `timeZone`; NaN when it is not that, or not a local time that exists. */
export function readZohoDateTime(text: unknown, timeZone: string): number {
  const m = /^(\d{1,2})-([A-Za-z]{3})[A-Za-z]*-(\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? "").trim());
  const month = m ? MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase()) : -1;
  if (!m || month < 0) return NaN;
  const date = `${m[3]}-${pad(month + 1)}-${pad(Number(m[1]))}`;
  const minutes = Number(m[4]) * 60 + Number(m[5]);
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return NaN;
  const at = zonedToUtc(date, minutes, timeZone) + Number(m[6] ?? 0) * 1000;
  const p = localParts(at, timeZone);
  return p.date === date && p.minutes === minutes ? at : NaN;
}

/** A slot as Zoho writes it, "10:00" or "07:00 AM" (by the account's time format), as minutes after midnight; null otherwise. */
export function slotMinutes(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})(?:\s*([AaPp])\.?[Mm]\.?)?$/.exec(text.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  } else if (h > 23) return null;
  return h * 60 + min;
}

/** "30 mins", "1 hour", "1 hour 30 mins", "2 hrs" as minutes; null when it is not one of those. */
export function minutesOf(text: unknown): number | null {
  const t = String(text ?? "").trim().toLowerCase();
  const m = /^(?:(\d{1,3})\s*(?:hours?|hrs?))?\s*(?:(\d{1,4})\s*(?:mins?|minutes?))?$/.exec(t);
  if (!t || !m || (m[1] === undefined && m[2] === undefined)) return null;
  const n = Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
  return n > 0 ? n : null;
}

const https = (v: unknown): string | null => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};
export const httpsUrl = https;

/**
 * A service's price in minor units, or null. Zoho gives `price` in the major unit with `currency`. A price of 0 is
 * read as "no price set", not as "free": Zoho does not tell the two apart (README: To verify).
 */
export function priceOf(s: ZohoService): { total: number; currency: string } | null {
  const currency = String(s.currency ?? "").toUpperCase();
  const total = toMinor(typeof s.price === "string" ? s.price.trim() : s.price, currency);
  return total !== null && total > 0 ? { total, currency } : null;
}

/** The staff who give a service, as Zoho assigns them. */
export const staffOf = (s: ZohoService): string[] => (Array.isArray(s.assigned_staffs) ? s.assigned_staffs.filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(x)) : []);

/**
 * Why a service cannot be booked through this adapter, or null. Only one-to-one APPOINTMENT services with a length
 * and at least one staff member are; RESOURCE, CLASS (seats) and COLLECTIVE (a group of hosts) are not.
 */
export function notOnline(s: ZohoService): string | null {
  if (String(s.service_type ?? "APPOINTMENT").toUpperCase() !== "APPOINTMENT") return "type";
  const m = minutesOf(s.duration);
  if (m === null || m < 5 || m > 720) return "duration";
  if (!staffOf(s).length) return "staff";
  return null;
}

/** The services a connection offers: every one, or the ones the business chose. */
export const offered = (list: ZohoService[], only?: string[]) => list.filter((s) => !only || only.includes(s.id));

/** One service as appt/1 lists it (§5). With capability `staff`, `staff_ids` names who gives it. */
export function serviceOf(s: ZohoService, staffIds?: Set<string>) {
  const price = priceOf(s);
  const online = !notOnline(s);
  const minutes = minutesOf(s.duration);
  const staff = staffOf(s).filter((id) => !staffIds || staffIds.has(id));
  return {
    id: s.id,
    name: plain(s.name, 120) || `Service ${s.id}`,
    ...(plain(s.description, 1000) ? { description: plain(s.description, 1000) } : {}),
    duration_minutes: minutes !== null && minutes >= 5 && minutes <= 720 ? minutes : 30,
    price: price ? price.total : null,
    ...(price ? { currency: price.currency } : {}),
    bookable_online: online,
    ...(online ? { methods: ["instant" as const] } : {}),
    ...(online && staff.length ? { staff_ids: staff } : {}),
  };
}

/** A staff member as appt/1 lists one (§6): only the name the business shows, the designation, the services. */
export function staffEntry(p: ZohoStaff, services: ZohoService[]) {
  const ids = services.filter((s) => !notOnline(s) && staffOf(s).includes(p.id)).map((s) => s.id);
  return { id: p.id, name: plain(p.name, 120) || `Staff ${p.id}`, ...(plain(p.designation, 60) ? { role: plain(p.designation, 60) } : {}), service_ids: ids };
}

/** An appointment's start and end as instants: the ISO times when Zoho gives them, else its local times in `time_zone`. */
export function timesOf(a: ZohoAppointment, fallbackZone: string): { start: number; end: number } | null {
  const zone = validZone(a.time_zone) ? a.time_zone : fallbackZone;
  const start = !Number.isNaN(Date.parse(String(a.iso_start_time))) ? Date.parse(String(a.iso_start_time)) : readZohoDateTime(a.start_time, zone);
  if (Number.isNaN(start)) return null;
  let end = !Number.isNaN(Date.parse(String(a.iso_end_time))) ? Date.parse(String(a.iso_end_time)) : readZohoDateTime(a.end_time, zone);
  if (Number.isNaN(end) || end <= start) {
    const m = minutesOf(a.duration);
    if (m === null) return null;
    end = start + m * 60_000;
  }
  return { start, end };
}

/**
 * Zoho's appointment status as appt/1's state (README: states). Zoho's list names UPCOMING, ONGOING, PENDING, CANCEL,
 * COMPLETED, NO_SHOW, PENDING_PAYMENT and PAYMENT_FAILURE; answers write them in lower case. An upcoming appointment
 * whose end has passed reads as completed. null for a status Zoho does not document.
 */
export function stateOf(a: ZohoAppointment, end: number, now: number): ApptState | null {
  const s = a.status.trim().toLowerCase().replace(/[\s-]/g, "_");
  if (s === "upcoming" || s === "ongoing" || s === "confirmed") return end <= now ? "completed" : "confirmed";
  if (s === "pending" || s === "pending_payment") return "requested";
  if (s === "cancel" || s === "cancelled" || s === "canceled" || s === "payment_failure") return "cancelled";
  if (s === "completed") return "completed";
  if (s === "noshow" || s === "no_show") return "no_show";
  return null;
}
