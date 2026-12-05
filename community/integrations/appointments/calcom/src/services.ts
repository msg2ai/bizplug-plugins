/**
 * Cal.com event types as appt/1 services (README: How Cal.com maps to appt/1). Pure functions: what an event type
 * offers, and how a time of it is booked.
 */
import { asMinor, cap, plain, type ApptMethod } from "../../../kit/src/index.ts";
import type { CalBookingField, CalEventType, CalSchedule } from "./calcom.ts";

/** The system booking fields this adapter fills or that need no answer (event type output, `field` of each). */
const FILLED = new Set(["name", "email", "notes", "location", "title", "guests", "rescheduleReason", "attendeePhoneNumber", "smsReminderNumber", "aiAgentCallPhoneNumber"]);

const policyOf = (e: CalEventType) => (e.confirmationPolicy && !e.confirmationPolicy.disabled && (e.confirmationPolicy.type === "always" || e.confirmationPolicy.type === "time") ? e.confirmationPolicy : null);

/** The price of a paid event type in minor units (Cal.com keeps a payment app's price in the smallest unit), or null. */
export function paidPrice(e: CalEventType): { total: number; currency: string } | null {
  if (typeof e.price !== "number" || e.price <= 0) return null;
  const currency = String(e.currency ?? "").toUpperCase();
  const total = asMinor(e.price, currency);
  return total === null ? null : { total, currency };
}

/** True for a paid event type, even one whose price cannot be passed on exactly. */
const paid = (e: CalEventType) => typeof e.price === "number" && e.price > 0;

/** A booking question the business added and made required: BizPlug cannot answer it, so the booking page must. */
const asksMore = (fields: CalBookingField[] | undefined) => (fields ?? []).some((f) => f && f.required === true && f.hidden !== true && !FILLED.has(String(f.field)));

/** True when the attendee's phone number is a required question. */
export const phoneRequired = (e: CalEventType) => (e.bookingFields ?? []).some((f) => f?.field === "attendeePhoneNumber" && f.required === true && f.hidden !== true);

/** Why an event type cannot be booked through this adapter at all, or null. */
export function notOnline(e: CalEventType): string | null {
  if (e.seats && !e.seats.disabled) return "seats";
  if (typeof e.seatsPerTimeSlot === "number" && e.seatsPerTimeSlot > 0) return "seats";
  if (e.recurrence && !(e.recurrence as { disabled?: boolean }).disabled) return "recurring";
  if (e.bookingRequiresAuthentication) return "sign_in";
  if (e.requiresBookerEmailVerification) return "email_verification";
  return null;
}

/** On the business's own booking page only: paid (Cal.com takes the payment there), or it asks questions BizPlug cannot answer. */
export const pageOnly = (e: CalEventType) => paid(e) || asksMore(e.bookingFields);

const https = (v: unknown): string | null => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

/** How a time of this event type is booked: on its page, confirmed at once, or confirmed by the business (always, or within a notice). */
export function methodsAt(e: CalEventType, start: number, now: number): ApptMethod[] {
  if (pageOnly(e)) return https(e.bookingUrl) ? ["partner_link"] : [];
  const p = policyOf(e);
  if (!p) return ["instant"];
  if (p.type === "always") return ["host_confirms"];
  const n = Number(p.noticeThreshold?.count);
  const ms = Number.isFinite(n) && n > 0 ? n * (p.noticeThreshold?.unit === "hours" ? 3_600_000 : 60_000) : 0;
  return start - now < ms ? ["host_confirms"] : ["instant"];
}

/** The methods a service lists before a time is chosen. */
function methodsOf(e: CalEventType): ApptMethod[] {
  if (pageOnly(e)) return https(e.bookingUrl) ? ["partner_link"] : [];
  const p = policyOf(e);
  return !p ? ["instant"] : p.type === "always" ? ["host_confirms"] : ["instant", "host_confirms"];
}

/** The event types a connection offers: not hidden, and among the chosen ones when the business chose. */
export const offered = (types: CalEventType[], only?: number[]) => types.filter((e) => !e.hidden && (!only || only.includes(e.id)));

/** One event type as an appt/1 service (§5). */
export function serviceOf(e: CalEventType) {
  const price = paidPrice(e);
  const methods = methodsOf(e);
  const online = !notOnline(e) && methods.length > 0;
  const durations = Array.isArray(e.lengthInMinutesOptions) ? [...new Set(e.lengthInMinutesOptions.filter((n) => Number.isInteger(n) && n >= 5 && n <= 720))].sort((a, b) => a - b) : [];
  return {
    id: String(e.id),
    name: plain(e.title, 120) || `Event type ${e.id}`,
    ...(plain(e.description, 1000) ? { description: plain(e.description, 1000) } : {}),
    duration_minutes: e.lengthInMinutes,
    ...(durations.length > 1 ? { durations } : {}),
    // Cal.com states a price only for a paid event type. Without one it says nothing about what the visit costs.
    price: price ? price.total : null,
    ...(price ? { currency: price.currency } : {}),
    bookable_online: online,
    ...(online ? { methods } : {}),
    ...(paid(e) ? { payment: "on_booking_page" } : {}),
  };
}

const DAY: Record<string, string> = { Monday: "mon", Tuesday: "tue", Wednesday: "wed", Thursday: "thu", Friday: "fri", Saturday: "sat", Sunday: "sun" };
const ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** The default schedule's weekly hours as location hours (§4), in order. Overrides (one-off dates) are not hours. */
export function hoursOf(s: CalSchedule | null): { day: string; open: string; close: string }[] {
  const out: { day: string; open: string; close: string }[] = [];
  for (const a of s?.availability ?? []) {
    if (!/^\d{2}:\d{2}$/.test(a.startTime ?? "") || !/^\d{2}:\d{2}$/.test(a.endTime ?? "")) continue;
    for (const d of a.days ?? []) if (DAY[d]) out.push({ day: DAY[d], open: a.startTime, close: a.endTime === "23:59" ? "24:00" : a.endTime });
  }
  return out.sort((a, b) => ORDER.indexOf(a.day) - ORDER.indexOf(b.day) || (a.open < b.open ? -1 : 1));
}

/** The business's booking page: an event type's page without the event type (`https://cal.com/<username>`). */
export function bookingPage(types: CalEventType[]): string | null {
  for (const e of types) {
    const url = https(e.bookingUrl);
    if (!url) continue;
    const u = new URL(url);
    u.pathname = u.pathname.replace(/\/[^/]+\/?$/, "") || "/";
    u.search = "";
    return cap(u.toString().replace(/\/$/, ""), 500);
  }
  return null;
}

/**
 * The event type's own page at the offered day and time, for `partner_link`. Cal.com's booking page reads `month`,
 * `date` and `slot` from its address (the "Booking link date range" page names all three), and `duration` for a
 * length other than the default (README: To verify).
 */
export function pageAt(e: CalEventType, date: string, start: string, duration?: number): string | null {
  const url = https(e.bookingUrl);
  if (!url) return null;
  const u = new URL(url);
  u.searchParams.set("month", date.slice(0, 7));
  u.searchParams.set("date", date);
  u.searchParams.set("slot", start);
  if (duration && duration !== e.lengthInMinutes) u.searchParams.set("duration", String(duration));
  return u.toString();
}
