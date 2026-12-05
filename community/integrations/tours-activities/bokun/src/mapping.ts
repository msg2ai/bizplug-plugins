/**
 * OCTO's products, options, units and availability as activity/1 answers them (README: How Bókun maps to the
 * contract). Pure functions: nothing here calls Bókun.
 *
 *   activity/1 product    an OCTO product with one of its options (Bókun: an experience and one of its rates):
 *                         id `<productId>:<optionId>`
 *   ticket category       an OCTO unit (Bókun: a pricing category): adult, child...
 *   start time            an OCTO availability (`localDateTimeStart` with its UTC offset), `id` kept for booking
 *   money                 OCTO pricing `retail`: an integer in minor units with `currencyPrecision`; passed on only
 *                         when the precision is the currency's (kit money.ts), never rounded
 */
import { asMinor, cap, isoSeconds, minorDigits, plain, priceable, publicHttps } from "../../../kit/src/index.ts";
import type { OctoAvailability, OctoLocation, OctoOption, OctoPricing, OctoProduct, OctoUnit } from "./octo.ts";

const PART = /^[A-Za-z0-9._-]{1,40}$/;
/** OCTO writes a local date-time with its offset: 2027-05-12T09:30:00+02:00. */
const LOCAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The activity/1 product id of an OCTO product and option, or null when the two ids cannot make one. */
export const productKey = (p: { id: unknown }, o: { id: unknown }): string | null =>
  typeof p.id === "string" && typeof o.id === "string" && PART.test(p.id) && PART.test(o.id) ? `${p.id}:${o.id}` : null;

export function splitKey(id: string): { productId: string; optionId: string } | null {
  const m = /^([A-Za-z0-9._-]{1,40}):([A-Za-z0-9._-]{1,40})$/.exec(id);
  return m ? { productId: m[1], optionId: m[2] } : null;
}

/** An OCTO price in activity/1's minor units: only in `currency`, only when its precision is the currency's. */
export function minorOf(p: OctoPricing | undefined | null, currency: string): number | null {
  if (!p || p.currency !== currency || !priceable(currency) || p.currencyPrecision !== minorDigits(currency)) return null;
  return asMinor(p.retail, currency);
}

const fromPrice = (pricing: OctoPricing[] | undefined, currency: string) => minorOf((pricing ?? []).find((x) => x.currency === currency), currency);

const UNIT_NAMES: Record<string, string> = { ADULT: "Adult", YOUTH: "Youth", CHILD: "Child", INFANT: "Infant", FAMILY: "Family", SENIOR: "Senior", STUDENT: "Student", MILITARY: "Military", OTHER: "Ticket" };

export function category(u: OctoUnit, currency: string) {
  const r = u.restrictions ?? {};
  return {
    id: u.id,
    name: cap(plain(u.title, 80) || plain(u.internalName, 80) || UNIT_NAMES[String(u.type)] || "Ticket", 80),
    ...(Number.isInteger(r.minAge) ? { min_age: r.minAge } : {}),
    ...(Number.isInteger(r.maxAge) && (r.maxAge as number) < 120 ? { max_age: r.maxAge } : {}),
    price: fromPrice(u.pricingFrom, currency),
  };
}

const HOURS: Record<string, number> = { minute: 1 / 60, hour: 1, day: 24 };

/**
 * The option's cancellation cut-off. Bókun gives only the moment up to which a booking is fully refundable, and a
 * cut-off of 9999 days for "never" (Bókun OCTO guide): that is a booking with no free cancellation.
 */
export function cancellation(o: OctoOption): { summary: string; refund_schedule?: { hours_before_start: number; refund_percent: number }[] } | null {
  const amount = o.cancellationCutoffAmount;
  const per = HOURS[String(o.cancellationCutoffUnit)];
  const text = plain(o.cancellationCutoff, 300);
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || !per) return text ? { summary: text } : null;
  const hours = Math.ceil(amount * per);
  if (o.cancellationCutoffUnit === "day" && amount >= 9999) return { summary: "Not refundable: this booking cannot be cancelled for a refund.", refund_schedule: [] };
  return { summary: text || (hours ? `Free cancellation up to ${hours} hours before the start.` : "Free cancellation until the start."), refund_schedule: [{ hours_before_start: hours, refund_percent: 100 }] };
}

function meetingPoint(locations: OctoLocation[] | undefined) {
  const l = (locations ?? []).find((x) => x?.types?.includes("START")) ?? (locations ?? []).find((x) => x?.types?.includes("REDEMPTION"));
  if (!l) return undefined;
  const a = l.place?.postalAddress;
  const address = a ? [a.streetAddress, [a.postalCode, a.addressLocality].filter(Boolean).join(" "), a.addressCountry].map((x) => plain(x, 120)).filter(Boolean).join(", ") : "";
  const name = plain(l.title, 200) || address;
  if (!name) return undefined;
  const lat = l.place?.latitude;
  const lng = l.place?.longitude;
  return { name, ...(address ? { address: cap(address, 300) } : {}), ...(typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { latitude: lat, longitude: lng } : {}) };
}

/** True for an option sold for a start time; false for one sold for a whole day (OPENING_HOURS: a day ticket, a pass). */
export const timed = (p: OctoProduct) => p.availabilityType !== "OPENING_HOURS";

/** One activity/1 product: an OCTO product with one option, priced in `currency`. Null when it cannot be offered. */
export function toProduct(p: OctoProduct, o: OctoOption, currency: string, many: boolean) {
  const id = productKey(p, o);
  const units = (o.units ?? []).filter((u) => typeof u?.id === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(u.id));
  if (!id || !units.length) return null;
  const productTitle = plain(p.title, 120) || plain(p.internalName, 120);
  const optionTitle = plain(o.title, 80) || plain(o.internalName, 80);
  const title = cap(many && optionTitle && optionTitle !== productTitle ? `${productTitle} - ${optionTitle}` : productTitle || optionTitle, 120);
  if (!title) return null;
  const images = (p.media ?? []).filter((m) => typeof m?.type === "string" && m.type.startsWith("image/") && m.rel !== "LOGO").map((m) => publicHttps(m.src)).filter((u): u is URL => u !== null).map((u) => u.toString()).slice(0, 5);
  const r = o.restrictions ?? {};
  const meet = meetingPoint(p.locations);
  const cancel = cancellation(o);
  return {
    id,
    title,
    ...(plain(p.description, 2000) || plain(p.shortDescription, 2000) ? { description: plain(p.description, 2000) || plain(p.shortDescription, 2000) } : {}),
    ...(images.length ? { image_urls: images } : {}),
    ...(Number.isInteger(p.durationMinutesFrom) && (p.durationMinutesFrom as number) > 0 ? { duration_minutes: p.durationMinutesFrom } : {}),
    timed: timed(p),
    ...(meet ? { meeting_point: meet } : {}),
    ticket_categories: units.map((u) => category(u, currency)),
    ...(Number.isInteger(r.minUnits) && (r.minUnits as number) > 0 ? { min_tickets: r.minUnits } : {}),
    ...(Number.isInteger(r.maxUnits) && (r.maxUnits as number) > 0 ? { max_tickets: r.maxUnits } : {}),
    ...(cancel ? { cancellation: cancel } : {}),
  };
}

export type Slot = { date: string; start?: string; local_time?: string; available: boolean; reason?: "sold_out" | "closed" | "too_soon"; remaining: number | null; prices?: { category: string; price: number | null }[]; availabilityId: string };

/**
 * One OCTO availability as an activity/1 slot. The local date and time are OCTO's own (its local date-time and
 * offset), the UTC start is read from them. A cut-off passed (`utcCutoffAt`) is `too_soon`. Null when the
 * date-time is not in OCTO's form.
 */
export function toSlot(a: OctoAvailability, p: OctoProduct, currency: string, now: number): Slot | null {
  const m = typeof a?.localDateTimeStart === "string" ? LOCAL.exec(a.localDateTimeStart) : null;
  if (!m || typeof a.id !== "string" || !a.id) return null;
  const at = Date.parse(a.localDateTimeStart);
  if (Number.isNaN(at)) return null;
  const withTime = timed(p) && !a.allDay;
  const cutoff = typeof a.utcCutoffAt === "string" ? Date.parse(a.utcCutoffAt) : NaN;
  const reason = a.status === "SOLD_OUT" ? "sold_out" : a.status === "CLOSED" ? "closed" : !Number.isNaN(cutoff) && cutoff <= now ? "too_soon" : !a.available ? "sold_out" : null;
  const remaining = a.status === "FREESALE" ? null : Number.isInteger(a.vacancies) && (a.vacancies as number) >= 0 ? (a.vacancies as number) : null;
  const prices = (a.unitPricing ?? []).filter((x) => typeof x?.unitId === "string").map((x) => ({ category: x.unitId as string, price: minorOf(x, currency) }));
  return {
    date: m[1],
    ...(withTime ? { start: isoSeconds(at), local_time: m[2] } : {}),
    available: !reason,
    ...(reason ? { reason } : {}),
    remaining: reason === "sold_out" ? 0 : remaining,
    ...(prices.length ? { prices } : {}),
    availabilityId: a.id,
  };
}

/** A slot as GET /v1/availability answers it: without the OCTO availability id (it goes, sealed, into an offer). */
export const publicSlot = ({ availabilityId: _a, ...s }: Slot) => s;
