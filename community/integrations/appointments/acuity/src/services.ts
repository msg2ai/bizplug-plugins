/**
 * Acuity appointment types as appt/1 services (README: How Acuity maps to appt/1). Pure functions: what a type offers,
 * and how a time of it is booked.
 */
import { plain, toMinor, type ApptMethod } from "../../../kit/src/index.ts";
import type { AcuityForm, AcuityType } from "./acuity.ts";
import { https, type Connection } from "./connection.ts";

/** Deleted types answer `active: "false"` (documented as a string); read either way. */
const active = (t: AcuityType) => t.active !== false && t.active !== "false";

/** The types a connection offers: not deleted, 5 to 720 minutes long; the chosen ones when the business chose, else the ones not private. */
export const offered = (types: AcuityType[], only?: number[]) => types.filter((t) => active(t) && t.duration >= 5 && t.duration <= 720 && (only ? only.includes(t.id) : t.private !== true));

/** True when the type states a price above zero, even one that cannot be passed on exactly. */
export const paid = (t: AcuityType) => typeof t.price === "string" && /^\d+(\.\d+)?$/.test(t.price.trim()) && /[1-9]/.test(t.price);

/**
 * The price in minor units, or null. Acuity's `price` is a decimal string in the account's currency; "0.00" is also
 * what a type without a price says, so it is not read as free.
 */
export function priceOf(t: AcuityType, currency?: string): number | null {
  if (!currency || !paid(t)) return null;
  return toMinor(t.price, currency);
}

/** Why a type cannot be booked through this adapter at all, or null. */
export function notOnline(t: AcuityType): string | null {
  if (t.type === "class" || t.type === "series") return "class";
  if (!Array.isArray(t.calendarIDs) || t.calendarIDs.length === 0) return "no_calendar";
  return null;
}

/** An intake form on this type, shown to clients, with a required field: BizPlug cannot answer it, the page must. */
export const asksMore = (t: AcuityType, forms: AcuityForm[]) =>
  forms.some((f) => f.hidden !== true && (f.appointmentTypeIDs ?? []).includes(t.id) && (f.fields ?? []).some((x) => x && x.required === true));

/** On the business's own scheduling page only: priced (unless the business takes payment at the visit), or a required question. */
export const pageOnly = (t: AcuityType, forms: AcuityForm[], conn: Connection) => (paid(t) && !conn.payAtVisit) || asksMore(t, forms);

/** How a time of this type is booked. Acuity has no "the business confirms" step: a booking is made, or it is not. */
export function methodsOf(t: AcuityType, forms: AcuityForm[], conn: Connection): ApptMethod[] {
  if (notOnline(t)) return [];
  if (pageOnly(t, forms, conn)) return conn.page ? ["partner_link"] : [];
  return ["instant"];
}

/** What the customer pays where, as far as the business told: at the visit when it said so; else not known. */
export const paymentOf = (t: AcuityType, conn: Connection) => (paid(t) && conn.payAtVisit ? "at_business" : undefined);

/** One appointment type as an appt/1 service (§5). */
export function serviceOf(t: AcuityType, forms: AcuityForm[], conn: Connection, calendars: Set<number>) {
  const price = priceOf(t, conn.currency);
  const methods = methodsOf(t, forms, conn);
  const online = methods.length > 0;
  const payment = paymentOf(t, conn);
  const staff = (t.calendarIDs ?? []).filter((id) => calendars.has(id)).map(String);
  return {
    id: String(t.id),
    name: plain(t.name, 120) || `Appointment type ${t.id}`,
    ...(plain(t.description, 1000) ? { description: plain(t.description, 1000) } : {}),
    ...(plain(t.category, 60) ? { category: plain(t.category, 60) } : {}),
    duration_minutes: t.duration,
    price,
    ...(price !== null ? { currency: conn.currency } : {}),
    bookable_online: online,
    ...(online ? { methods } : {}),
    ...(payment ? { payment } : {}),
    ...(staff.length ? { staff_ids: staff } : {}),
  };
}

/**
 * The business's scheduling page at this appointment type (and calendar), for `partner_link`. Acuity's scheduling page
 * reads `appointmentType` and `calendarID` from its address (README: to verify); it is not given a day.
 */
export function pageAt(conn: Connection, typeId: number, calendarId?: string): string | null {
  const url = https(conn.page);
  if (!url) return null;
  const u = new URL(url);
  u.searchParams.set("appointmentType", String(typeId));
  if (calendarId) u.searchParams.set("calendarID", calendarId);
  return u.toString();
}
