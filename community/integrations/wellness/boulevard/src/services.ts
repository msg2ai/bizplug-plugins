/**
 * Boulevard's cart menu as appt/1 services and staff, and its location as appt/1's location (README: How Boulevard
 * maps to appt/1). Pure functions.
 */
import { plain, type ApptMethod } from "../../../kit/src/index.ts";
import type { BlvdCart, BlvdItem, BlvdLocation } from "./boulevard.ts";

/** appt/1 ids: `^[A-Za-z0-9._:-]{1,64}$`. Boulevard's ids (`urn:blvd:Service:<uuid>`) fit; one that does not is not offered. */
export const ID = /^[A-Za-z0-9._:-]{1,64}$/;

/** What decides how a time is booked, for every service of the connection. */
export type Terms = {
  /** The location takes appointments online (`Location.allowOnlineBooking`). */
  online: boolean;
  /** The cart asks for a card before checkout (`Cart.features.paymentInfoRequired`): BizPlug cannot give one. */
  cardRequired: boolean;
  /** The business's own booking page, for `partner_link`, when there is one. */
  bookingUrl?: string;
  /** The currency the business's prices are in (Boulevard's `Money` names none). */
  currency?: string;
};

export type Item = BlvdItem & { category: string };

/** The menu's bookable services that are not disabled, with their category. Products, memberships and gift cards are not services. */
export function itemsOf(menu: BlvdCart): Item[] {
  const out: Item[] = [];
  const seen = new Set<string>();
  for (const c of menu.availableCategories ?? []) {
    for (const i of c?.availableItems ?? []) {
      if (!i || i.__typename !== "CartAvailableBookableItem" || i.disabled || !ID.test(String(i.id)) || seen.has(i.id)) continue;
      const d = i.listDurationRange;
      if (!d || !Number.isInteger(d.min) || d.min < 5 || d.max > 720) continue;
      seen.add(i.id);
      out.push({ ...i, category: plain(c.name, 60) });
    }
  }
  return out;
}

/** How a service is booked: at once (a time is reserved and checked out), or on the business's own page when a card is required. */
export function methodsOf(t: Terms): ApptMethod[] {
  if (!t.online) return [];
  if (t.cardRequired) return t.bookingUrl ? ["partner_link"] : [];
  return ["instant"];
}

/** The staff a service may be booked with: its staff variants that name a person. */
export const staffOf = (i: BlvdItem) => [...new Set((i.staffVariants ?? []).map((v) => v?.staff?.id).filter((x): x is string => typeof x === "string" && ID.test(x)))];

/** The variant of a service for one staff member, or undefined. */
export const variantFor = (i: BlvdItem, staff: string) => (i.staffVariants ?? []).find((v) => v?.staff?.id === staff);

/** A price Boulevard states exactly for this service: one list price for every staff member (minor units, before tax). */
export function listPrice(i: BlvdItem, t: Terms): number | null {
  const p = i.listPriceRange;
  if (!t.currency || !p || p.variable || !Number.isInteger(p.min) || p.min < 0 || p.min !== p.max) return null;
  return p.min;
}

/** One menu item as an appt/1 service (§5). */
export function serviceOf(i: Item, t: Terms) {
  const methods = methodsOf(t);
  const price = listPrice(i, t);
  const staff = staffOf(i);
  return {
    id: i.id,
    name: plain(i.name, 120) || "Service",
    ...(plain(i.description, 1000) ? { description: plain(i.description, 1000) } : {}),
    ...(i.category ? { category: i.category } : {}),
    // With a length per staff member, the shortest; the times and the offer say the length of each.
    duration_minutes: i.listDurationRange!.min,
    price,
    ...(price !== null ? { currency: t.currency } : {}),
    bookable_online: methods.length > 0,
    ...(methods.length ? { methods } : {}),
    ...(methods.length ? { payment: t.cardRequired ? "on_booking_page" : "at_business" } : {}),
    ...(staff.length ? { staff_ids: staff } : {}),
  };
}

/** Everyone the services name, with the services each gives (§6). */
export function staffList(items: BlvdItem[]) {
  const by = new Map<string, { id: string; name: string; role?: string; service_ids: string[] }>();
  for (const i of items) {
    for (const v of i.staffVariants ?? []) {
      const s = v?.staff;
      if (!s || !ID.test(String(s.id))) continue;
      const name = plain(s.displayName, 120);
      if (!name) continue;
      const one = by.get(s.id) ?? { id: s.id, name, ...(plain(s.role?.name, 60) ? { role: plain(s.role?.name, 60) } : {}), service_ids: [] };
      if (!one.service_ids.includes(i.id)) one.service_ids.push(i.id);
      by.set(s.id, one);
    }
  }
  return [...by.values()].slice(0, 100);
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const two = (n: number) => String(n).padStart(2, "0");
const at = (h: { hour: number | null; minute: number | null } | null | undefined) => {
  if (!h || !Number.isInteger(h.hour) || h.hour! < 0 || h.hour! > 24) return null;
  const m = Number.isInteger(h.minute) ? h.minute! : 0;
  return m < 0 || m > 59 ? null : `${two(h.hour!)}:${two(m)}`;
};

/** `Location.hours` (seven days, Sunday first) as appt/1 hours, when the business shows them. */
export function hoursOf(l: BlvdLocation): { day: string; open: string; close: string }[] {
  if (!l.showLocationHours || !Array.isArray(l.hours) || l.hours.length !== 7) return [];
  const out: { day: string; open: string; close: string }[] = [];
  l.hours.forEach((d, n) => {
    const open = at(d?.start);
    const close = at(d?.finish);
    if (d?.open && open && close && (open < close || close === "00:00")) out.push({ day: DAYS[n], open, close: close === "00:00" ? "24:00" : close });
  });
  return out.sort((a, b) => ORDER.indexOf(a.day) - ORDER.indexOf(b.day));
}

/** An https address, or null. */
export function https(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

/** The location's address as appt/1's: a country only when it is a two-letter code. */
export function addressOf(l: BlvdLocation) {
  const a = l.address ?? {};
  const country = typeof a.country === "string" && /^[A-Za-z]{2}$/.test(a.country.trim()) ? a.country.trim().toUpperCase() : undefined;
  const out: Record<string, string> = {};
  if (plain(a.line1, 200)) out.line1 = plain(a.line1, 200);
  if (plain(a.line2, 200)) out.line2 = plain(a.line2, 200);
  if (plain(a.city, 100)) out.city = plain(a.city, 100);
  if (plain(a.zip, 20)) out.postal_code = plain(a.zip, 20);
  if (country) out.country = country;
  return Object.keys(out).length ? out : null;
}
