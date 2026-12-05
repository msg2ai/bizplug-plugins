/**
 * Rezdy's products, price options and sessions as activity/1 answers them (README: How Rezdy maps to the contract).
 * Pure functions: nothing here calls Rezdy.
 *
 *   activity/1 product    a Rezdy product with `bookingMode: "INVENTORY"` (sold for sessions): id its `productCode`
 *   ticket category       a price option priced per quantity (`priceGroupType` EACH or unset): id the option's `id`,
 *                         booked by its `label` (Rezdy books quantities by `optionLabel`)
 *   start time            a session: `startTimeLocal` (supplier's local time) gives the date and local time, `startTime`
 *                         (ISO 8601) the UTC start; both must be the same instant in the product's time zone
 *   money                 decimals in the major unit, passed on only when exact in minor units (kit money.ts)
 */
import { ACTIVITY_ID, cap, isTimeZone, isoSeconds, plain, publicHttps, toMinor, zonedTime } from "../../../kit/src/index.ts";
import type { PriceOption, Product, Session } from "./system.ts";

/** One ticket category: the price option it is, and how many seats one of it takes. */
export type Category = { id: string; label: string; seats: number; min?: number; max?: number; price: number | null };
export type Mapped = {
  code: string;
  currency: string;
  timeZone: string;
  categories: Category[];
  /** Fewest and most seats (participants) one booking may take, as Rezdy counts them. */
  minSeats?: number;
  maxSeats?: number;
  noticeMinutes: number;
  cancelDays?: number;
  confirmMode: NonNullable<Product["confirmMode"]>;
  confirmMin?: number;
  /** The product as GET /v1/products answers it. */
  view: Record<string, unknown> & { id: string; title: string; duration_minutes?: number; meeting_point?: { name: string } };
};

const int = (v: unknown): v is number => Number.isInteger(v);
const positive = (v: unknown): v is number => int(v) && v > 0;

/**
 * A tax or fee Rezdy adds on top of a price makes the listed prices not what a customer pays: such a product is left
 * out. A percentage tax included in the price changes nothing.
 */
const onlyIncludedTaxes = (p: Product) => (p.taxes ?? []).every((t) => t && t.taxType === "PERCENT" && t.priceInclusive === true);

/** A product's price options as ticket categories: per-quantity ones with an id and a label, labels unique. Null when none or two share a label. */
function categoriesOf(p: Product, currency: string): Category[] | null {
  const options = (p.priceOptions ?? []).filter((o): o is PriceOption & { id: number; label: string } => Boolean(o) && int(o.id) && typeof o.label === "string" && Boolean(o.label.trim()) && (o.priceGroupType ?? "EACH") === "EACH");
  if (!options.length) return null;
  const labels = new Set(options.map((o) => o.label.trim().toLowerCase()));
  if (labels.size !== options.length) return null;
  return options.map((o) => ({
    id: String(o.id),
    label: o.label,
    seats: positive(o.seatsUsed) ? o.seatsUsed : 1,
    ...(positive(o.minQuantity) ? { min: o.minQuantity } : {}),
    ...(positive(o.maxQuantity) ? { max: o.maxQuantity } : {}),
    price: toMinor(o.price, currency),
  }));
}

function meetingPoint(p: Product) {
  const a = p.locationAddress;
  if (!a) return undefined;
  const address = [a.addressLine, a.addressLine2, [a.postCode, a.city].filter(Boolean).join(" "), a.state, a.countryCode].map((x) => plain(x, 120)).filter(Boolean).join(", ");
  if (!address) return undefined;
  const lat = a.latitude;
  const lng = a.longitude;
  const located = typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
  return { name: cap(address, 200), address: cap(address, 300), ...(located ? { latitude: lat, longitude: lng } : {}) };
}

/** One activity/1 product from a Rezdy product sold in `currency`; null when it cannot be offered exactly. */
export function toProduct(p: Product, currency: string, fallbackZone: string): Mapped | null {
  if (!ACTIVITY_ID.test(p.productCode) || p.bookingMode !== "INVENTORY" || p.apiBookingSupported === false || p.currency !== currency || !onlyIncludedTaxes(p)) return null;
  const title = plain(p.name, 120);
  const categories = categoriesOf(p, currency);
  if (!title || !categories) return null;
  const description = plain(p.description, 2000) || plain(p.shortDescription, 2000);
  const images = (p.images ?? []).map((i) => publicHttps(i?.largeSizeUrl) ?? publicHttps(i?.itemUrl)).filter((u): u is URL => u !== null).map((u) => u.toString()).slice(0, 5);
  // Fewest and most tickets are published only when a ticket is a seat: otherwise Rezdy's limits count something else.
  const seatsAreTickets = categories.every((c) => c.seats === 1);
  const meet = meetingPoint(p);
  const days = int(p.cancellationPolicyDays) && p.cancellationPolicyDays > 0 ? p.cancellationPolicyDays : undefined;
  const page = publicHttps(p.bookingUrl)?.toString();
  return {
    code: p.productCode,
    currency,
    timeZone: p.timezone && isTimeZone(p.timezone) ? p.timezone : fallbackZone,
    categories,
    ...(positive(p.quantityRequiredMin) ? { minSeats: p.quantityRequiredMin } : {}),
    ...(positive(p.quantityRequiredMax) ? { maxSeats: p.quantityRequiredMax } : {}),
    noticeMinutes: int(p.minimumNoticeMinutes) && p.minimumNoticeMinutes > 0 ? p.minimumNoticeMinutes : 0,
    ...(days ? { cancelDays: days } : {}),
    confirmMode: p.confirmMode ?? "AUTOCONFIRM",
    ...(positive(p.confirmModeMinParticipants) ? { confirmMin: p.confirmModeMinParticipants } : {}),
    view: {
      id: p.productCode,
      title,
      ...(description ? { description } : {}),
      ...(images.length ? { image_urls: images } : {}),
      ...(positive(p.durationMinutes) ? { duration_minutes: p.durationMinutes } : {}),
      timed: true,
      ...(meet ? { meeting_point: meet } : {}),
      ticket_categories: categories.map((c) => ({ id: c.id, name: cap(plain(c.label, 80) || "Ticket", 80), price: c.price })),
      ...(seatsAreTickets && positive(p.quantityRequiredMin) ? { min_tickets: p.quantityRequiredMin } : {}),
      ...(seatsAreTickets && positive(p.quantityRequiredMax) ? { max_tickets: p.quantityRequiredMax } : {}),
      ...(days ? { cancellation: { summary: `Free cancellation up to ${days} day${days === 1 ? "" : "s"} before the start.`, refund_schedule: [{ hours_before_start: days * 24, refund_percent: 100 }] } } : {}),
      ...(page ? { booking_url: page } : {}),
    },
  };
}

export type Slot = { date: string; start: string; local_time: string; available: boolean; reason?: "sold_out" | "closed" | "too_soon"; remaining: number | null; prices?: { category: string; price: number | null }[]; local: string };

const LOCAL = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}):(\d{2})$/;

/**
 * One Rezdy session as an activity/1 slot, or null when its times are not in the documented form or disagree. A
 * session past its start, or inside the product's minimum notice, is `too_soon`; no seat left is `sold_out`. Session
 * prices (Rezdy's per-session overrides) are matched to categories by option id, else by label, and only for this
 * product (a shared session carries the price options of every product sharing it).
 */
export function toSlot(s: Session, m: Mapped, now: number): Slot | null {
  const local = typeof s.startTimeLocal === "string" ? LOCAL.exec(s.startTimeLocal) : null;
  const at = typeof s.startTime === "string" ? Date.parse(s.startTime) : NaN;
  if (!local || Number.isNaN(at)) return null;
  if (zonedTime(local[1], `${local[2]}:${local[3]}`, m.timeZone) !== at) return null;
  const remaining = int(s.seatsAvailable) && s.seatsAvailable >= 0 ? s.seatsAvailable : null;
  const reason = at - m.noticeMinutes * 60_000 <= now ? "too_soon" : remaining === 0 ? "sold_out" : null;
  const own = (s.priceOptions ?? []).filter((o) => o && (!o.productCode || o.productCode === m.code));
  const prices = m.categories
    .map((c) => {
      const o = own.find((x) => int(x.id) && String(x.id) === c.id) ?? own.find((x) => typeof x.label === "string" && x.label.trim().toLowerCase() === c.label.trim().toLowerCase());
      return o ? { category: c.id, price: toMinor(o.price, m.currency) } : null;
    })
    .filter((x): x is { category: string; price: number | null } => x !== null);
  return {
    date: local[1],
    start: isoSeconds(at),
    local_time: local[2],
    available: !reason,
    ...(reason ? { reason } : {}),
    remaining: reason === "sold_out" ? 0 : remaining,
    ...(prices.length ? { prices } : {}),
    local: s.startTimeLocal as string,
  };
}

/** A slot as GET /v1/availability answers it: without Rezdy's local start (it goes, sealed, into an offer). */
export const publicSlot = ({ local: _l, ...s }: Slot) => s;

/**
 * How Rezdy will take a booking of `seats` participants: AUTOCONFIRM at once, MANUAL for the business to confirm;
 * MANUAL_THEN_AUTO and AUTO_THEN_MANUAL switch at `confirmModeMinParticipants` (read here as: from that many
 * participants on, the second mode; README: To verify).
 */
export function confirmsAtOnce(m: Mapped, seats: number): boolean {
  if (m.confirmMode === "AUTOCONFIRM") return true;
  if (m.confirmMode === "MANUAL") return false;
  const reached = m.confirmMin !== undefined && seats >= m.confirmMin;
  return m.confirmMode === "MANUAL_THEN_AUTO" ? reached : !reached;
}
