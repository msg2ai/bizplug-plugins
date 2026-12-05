/**
 * The activity/1 adapter for Rezdy (DRAFT contract: ../../kit/contracts/activity-1.md), over the Rezdy API for
 * suppliers (src/system.ts).
 *
 *   connect       the supplier's own API key (Rezdy: Integrations, Rezdy API), checked with GET /products; the
 *                 supplier's name, alias, time zone and currency read from its products, its phone and website from
 *                 GET /companies/alias/{alias}; all sealed into the connection token. Nothing is stored.
 *   products      GET /products: every product sold for sessions (bookingMode INVENTORY), its per-quantity price options
 *   availability  GET /availability for the product and the local days asked: sessions, seats left, session prices
 *   quote         the session checked, then POST /bookings/quote: Rezdy's own amounts for exactly these quantities,
 *                 signed only when they are the sum of the lines
 *   book          GET /bookings?resellerReference= (a booking whose answer was lost is found), then the quote again,
 *                 then POST /bookings with that reference (made from the offer) and no payment: the business takes it
 *   state         GET /bookings/{orderNumber}; cancel: DELETE /bookings/{orderNumber}
 */
import { createHash } from "node:crypto";
import {
  ACTIVITY_METHODS,
  AdapterError,
  activityOffers,
  bad,
  cap,
  createActivityApp,
  createKit,
  isTimeZone,
  isoSeconds,
  json,
  placeOnce,
  plain,
  priceable,
  publicHttps,
  readActivityMethod,
  readActivityRange,
  readActivityRequest,
  readCustomer,
  readNote,
  toMinor,
  type ActivityRequest,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { confirmsAtOnce, publicSlot, toProduct, toSlot, type Mapped, type Slot } from "./mapping.ts";
import { E, Refused, RezdyClient, type Booking, type Order, type Product } from "./system.ts";

/** What the business gave when it connected, and what was read then; sealed inside the token BizPlug holds. */
export type Connection = {
  /** The business's Rezdy API key. */
  apiKey: string;
  supplierId: string;
  supplierName: string;
  /** The currency the products are sold in; products in another are left out. */
  currency: string;
  /** The supplier's IANA time zone: its first product's `timezone`. */
  timeZone: string;
  phone?: string;
  website?: string;
  /** The business's own booking page. Unset: no booking link is offered. */
  bookingUrl?: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The products are read again once they are this old. */
const CATALOG_MS = 60_000;
const MAX_REMEMBERED = 2_000;
const MAX_PRODUCTS = 200;
/** Rezdy's booking status in activity/1's states. */
const STATES: Record<Booking["status"], string> = { PROCESSING: "requested", NEW: "requested", ON_HOLD: "requested", PENDING_SUPPLIER: "requested", PENDING_CUSTOMER: "requested", CONFIRMED: "confirmed", CANCELLED: "cancelled", ABANDONED_CART: "cancelled" };
/** What an offer keeps, sealed, for the booking: the session's local start (Rezdy books by it) and the total signed. */
type Kept = { l: string; t: number };

/** The `resellerReference` of the one booking an offer can make on a connection (Rezdy: at most 30 characters). */
export function referenceOf(connectionId: string, offerKey: string): string {
  return `BIZPLUG-${createHash("sha256").update(`bizplug:${connectionId}:${offerKey}`).digest("hex").slice(0, 22)}`;
}

/** A customer's name as Rezdy keeps it: the last word is the last name. */
export function splitName(name: string): { firstName: string; lastName?: string } {
  const at = name.trim().lastIndexOf(" ");
  return at > 0 ? { firstName: name.slice(0, at).trim(), lastName: name.slice(at + 1).trim() } : { firstName: name.trim() };
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = activityOffers(kit);
  const client = (apiKey: string) => new RezdyClient({ api: cfg.api, fetch: kit.fetch }, apiKey);

  /** Every product this adapter can offer in `currency`, the first 200. */
  const mapAll = (list: Product[], currency: string, zone: string) => list.map((p) => toProduct(p, currency, zone)).filter((m): m is Mapped => m !== null).slice(0, MAX_PRODUCTS);

  /** Read once a minute for each connection, in this process's memory only; a reading that failed is not kept. */
  const catalogs = new Map<string, { at: number; value: Promise<Mapped[]> }>();
  function keep(id: string, value: Promise<Mapped[]>) {
    catalogs.delete(id);
    if (catalogs.size >= MAX_REMEMBERED) catalogs.delete(catalogs.keys().next().value!);
    catalogs.set(id, { at: kit.now(), value });
    value.catch(() => catalogs.get(id)?.value === value && catalogs.delete(id));
    return value;
  }
  function catalogOf(conn: Connected): Promise<Mapped[]> {
    const hit = catalogs.get(conn.id);
    if (hit && kit.now() - hit.at < CATALOG_MS && kit.now() >= hit.at) return hit.value;
    return keep(conn.id, client(conn.apiKey).products().then((list) => mapAll(list, conn.currency, conn.timeZone)));
  }
  const productOf = async (conn: Connected, id: string) => (await catalogOf(conn)).find((m) => m.code === id) ?? null;

  const labelOf = (name: string, n: number) => cap(`Rezdy: ${plain(name, 60) || "supplier"} (${n} product${n === 1 ? "" : "s"})`, 120);
  /** How a booking of `seats` is taken: at once when Rezdy confirms it, as a request when the business does; or on its page. */
  const methodsOf = (conn: Connected, m: Mapped, seats: number) => [confirmsAtOnce(m, seats) ? "instant" : "host_confirms", ...(conn.bookingUrl ? ["partner_link"] : [])];

  async function slotsOf(conn: Connected, m: Mapped, from: string, to: string): Promise<Slot[]> {
    const list = await client(conn.apiKey).sessions(m.code, from, to);
    return list
      .filter((s) => !s.productCode || s.productCode === m.code)
      .map((s) => toSlot(s, m, kit.now()))
      .filter((s): s is Slot => s !== null && s.date >= from && s.date <= to)
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  // ---------- connecting ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 200 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Rezdy API key is required.");
    let bookingUrl: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      const page = publicHttps(f.booking_url, 500);
      if (!page) throw bad("booking_url must be an https address, without a port, a user name or a password.");
      bookingUrl = page.toString();
    }
    const rezdy = client(apiKey);
    let list: Product[];
    try {
      list = await rezdy.products();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Rezdy does not know this API key.");
      if (e instanceof Refused) throw bad(`Rezdy did not accept this API key (${e.errorCode || e.answered}).`);
      throw e;
    }
    // The currency most offerable products are sold in; the supplier is read from the first of them.
    const currencies = [...new Set(list.map((p) => p.currency).filter((c): c is string => typeof c === "string" && priceable(c)))];
    const counts = currencies.map((c) => [c, mapAll(list, c, "UTC").length] as const).sort((a, b) => b[1] - a[1]);
    const currency = counts[0]?.[1] ? counts[0][0] : "";
    const first = list.find((p) => p.currency === currency && toProduct(p, currency, "UTC"));
    if (!currency || !first) throw bad("This Rezdy account has no product this adapter can offer: it needs products booked by session (inventory mode), priced per quantity, with no tax or fee added on top.");
    const timeZone = first.timezone && isTimeZone(first.timezone) ? first.timezone : "";
    if (!timeZone) throw bad("This Rezdy account's products have no time zone BizPlug can read.");
    const company = typeof first.supplierAlias === "string" && first.supplierAlias ? await rezdy.company(first.supplierAlias).catch(() => null) : null;
    const website = publicHttps(company?.website)?.toString();
    const phone = plain(company?.phone, 40);
    const name = plain(first.supplierName, 80) || plain(company?.companyName, 80) || "Rezdy supplier";
    const conn: Connected = {
      id: kit.tokens.newId(),
      apiKey,
      supplierId: cap(String(first.supplierId ?? first.supplierAlias ?? "rezdy"), 64),
      supplierName: name,
      currency,
      timeZone,
      ...(phone ? { phone } : {}),
      ...(website ? { website } : {}),
      ...(bookingUrl ? { bookingUrl } : {}),
    };
    const mapped = mapAll(list, currency, timeZone);
    void keep(conn.id, Promise.resolve(mapped));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(name, mapped.length) });
  }

  // ---------- reading ----------

  async function status(conn: Connected) {
    const list = await catalogOf(conn);
    return json(200, { ok: list.length > 0, label: labelOf(conn.supplierName, list.length), items: list.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const methods = new Set<string>();
    for (const m of await catalogOf(conn)) {
      // A product whose confirmation depends on the group size may be booked either way.
      for (const seats of [1, m.confirmMin ?? 1]) for (const x of methodsOf(conn, m, seats)) methods.add(x);
    }
    return json(200, {
      id: conn.supplierId,
      name: conn.supplierName,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(conn.phone ? { phone: conn.phone } : {}),
      ...(conn.website ? { website: conn.website } : {}),
      methods: ACTIVITY_METHODS.filter((x) => methods.has(x)),
    });
  }

  const products = async (conn: Connected) => json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: true, products: (await catalogOf(conn)).map((m) => m.view) });

  async function availability(conn: Connected, url: URL) {
    const r = readActivityRange(url, kit.now());
    const m = await productOf(conn, r.product);
    if (!m) throw new AdapterError("not_found", "No such product on this connection.");
    const slots = await slotsOf(conn, m, r.from, r.to);
    return json(200, { product: m.code, timezone: m.timeZone, currency: conn.currency, minor_unit: true, slots: slots.map(publicSlot) });
  }

  // ---------- quote ----------

  type Line = { category: string; name: string; quantity: number; unit_price: number; total: number };
  type Priced = { m: Mapped; slot: Slot; seats: number; lines: Line[]; total: number };
  type Refusal = { state: "unavailable" | "unknown"; reason: string; remaining?: number | null; alternatives?: { date: string; start?: string }[] };

  const orderOf = (m: Mapped, local: string, r: ActivityRequest): Order => ({
    items: [{ productCode: m.code, startTimeLocal: local, quantities: r.tickets.map((t) => ({ optionLabel: m.categories.find((c) => c.id === t.category)!.label, value: t.quantity })) }],
  });

  /** The tickets asked for, priced by Rezdy for exactly that session; or why not. */
  async function price(conn: Connected, r: ActivityRequest): Promise<Priced | Refusal> {
    const m = await productOf(conn, r.product);
    if (!m) return { state: "unavailable", reason: "unknown_product" };
    if (!r.start) throw bad("start is required for this product: one from /v1/availability.");
    if (r.extras?.length) return { state: "unavailable", reason: "unknown_extra" };
    const cats = new Map(m.categories.map((c) => [c.id, c]));
    if (r.tickets.some((t) => !cats.has(t.category))) return { state: "unavailable", reason: "unknown_category" };
    for (const t of r.tickets) {
      const c = cats.get(t.category)!;
      if (c.min !== undefined && t.quantity < c.min) return { state: "unavailable", reason: "too_few_tickets" };
      if (c.max !== undefined && t.quantity > c.max) return { state: "unavailable", reason: "too_many_tickets" };
    }
    const seats = r.tickets.reduce((n, t) => n + t.quantity * cats.get(t.category)!.seats, 0);
    if (m.minSeats !== undefined && seats < m.minSeats) return { state: "unavailable", reason: "too_few_tickets" };
    if (m.maxSeats !== undefined && seats > m.maxSeats) return { state: "unavailable", reason: "too_many_tickets" };

    const slots = await slotsOf(conn, m, r.date, r.date);
    const slot = slots.find((s) => s.start === r.start);
    const alternatives = () => slots.filter((s) => s !== slot && s.available && (s.remaining === null || s.remaining >= seats)).slice(0, 3).map((s) => ({ date: s.date, start: s.start }));
    if (!slot) return { state: "unavailable", reason: "closed", alternatives: alternatives() };
    if (!slot.available) return { state: "unavailable", reason: slot.reason ?? "sold_out", remaining: slot.remaining, alternatives: alternatives() };
    if (slot.remaining !== null && slot.remaining < seats) return { state: "unavailable", reason: "not_enough_places", remaining: slot.remaining, alternatives: alternatives() };

    // The session's own price comes first (Rezdy's per-session overrides), else the product's.
    const lines: Line[] = [];
    for (const t of r.tickets) {
      const c = cats.get(t.category)!;
      const unit = slot.prices?.find((p) => p.category === c.id)?.price ?? c.price;
      if (unit === null) return { state: "unavailable", reason: "no_price" };
      lines.push({ category: c.id, name: cap(plain(c.label, 80) || "Ticket", 80), quantity: t.quantity, unit_price: unit, total: unit * t.quantity });
    }
    const sum = lines.reduce((n, l) => n + l.total, 0);

    // Rezdy's own amounts for exactly this order: its rules checked, nothing reserved.
    let quoted: Booking;
    try {
      quoted = await client(conn.apiKey).quote(orderOf(m, slot.local, r));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      const reason = ({ [E.NOT_ENOUGH_SEATS]: "not_enough_places", [E.SESSION_NOT_FOUND]: "closed", [E.MIN_BOOK_AHEAD_START]: "too_soon", [E.MIN_BOOK_AHEAD_END]: "too_soon", [E.MIN_QUANTITY]: "too_few_tickets", [E.MAX_QUANTITY]: "too_many_tickets", [E.INVALID_PRICE_OPTION]: "unknown_category", [E.PRODUCT_NOT_FOUND]: "unknown_product" } as Record<string, string>)[e.errorCode];
      return reason ? { state: "unavailable", reason, alternatives: alternatives() } : { state: "unknown", reason: `Rezdy refused to price these tickets (${e.errorCode || e.answered}).` };
    }
    const total = toMinor(quoted.totalAmount, conn.currency);
    const item = quoted.items?.[0];
    const unitsAgree = r.tickets.every((t) => {
      const q = item?.quantities?.find((x) => x.optionLabel === cats.get(t.category)!.label);
      return !q || q.optionPrice === undefined || toMinor(q.optionPrice, conn.currency) === lines.find((l) => l.category === t.category)!.unit_price;
    });
    if ((quoted.totalCurrency && quoted.totalCurrency !== conn.currency) || total === null || total !== sum || !unitsAgree) return { state: "unknown", reason: "Rezdy's total for these tickets is not the sum of their prices (a fee, a tax or another price applies)." };
    return { m, slot, seats, lines, total };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readActivityRequest(body, kit.now());
    const priced = await price(conn, r);
    if ("state" in priced) return json(200, priced.state === "unknown" ? { state: "unknown", reason: cap(priced.reason, 200) } : priced);
    const { m, slot, seats, lines, total } = priced;
    const draft = offers.draft(conn, r, { keep: { l: slot.local, t: total } satisfies Kept });
    let link: string | undefined;
    if (conn.bookingUrl) {
      // The business's own page, with the product in its address, behind a link only this adapter can make.
      const page = new URL(conn.bookingUrl);
      for (const [k, v] of Object.entries({ product: m.code, date: r.date, time: slot.local_time, tickets: seats })) page.searchParams.set(k, String(v));
      link = kit.links.mint(conn, page.toString(), Date.parse(draft.valid_until as string) + 24 * 3600_000);
    }
    const methods = methodsOf(conn, m, seats).filter((x) => x !== "partner_link" || link);
    const offer = {
      ...draft,
      availability: { available: true, remaining: slot.remaining },
      activity: {
        product: { id: m.code, title: m.view.title },
        date: r.date,
        start: slot.start,
        local_time: slot.local_time,
        timezone: m.timeZone,
        ...(m.view.duration_minutes ? { duration_minutes: m.view.duration_minutes } : {}),
        ...(m.view.meeting_point ? { meeting_point: m.view.meeting_point } : {}),
      },
      lines,
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: true, subtotal: total, charges: [], discounts: [], taxes: [], total },
      ...(m.view.cancellation ? { cancellation: m.view.cancellation } : {}),
      booking: { methods, payment: methods.length === 1 && methods[0] === "partner_link" ? "partner_link" : "at_business", ...(link ? { direct_booking_url: link } : {}) },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  // ---------- booking ----------

  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = readActivityMethod(body, ACTIVITY_METHODS);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, kept, key } = offers.read<Kept>(conn, body.offer);
    const r = readActivityRequest(body, kit.now());
    if (!offers.same(offer, r)) throw bad("The product, date, start or tickets are not the ones quoted.");
    const booking = offer.booking as { methods: string[]; direct_booking_url?: string };
    if (!booking.methods.includes(method)) throw bad(`This quote cannot be booked by ${method}.`);
    if (method === "partner_link") {
      if (offers.expired(offer)) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: booking.direct_booking_url });
    }
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const rezdy = client(conn.apiKey);
    // Sent with the booking and made from the offer: a booking whose answer was lost is found by it, not made twice.
    const ref = referenceOf(conn.id, key);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        let b = await rezdy.findByRef(ref);
        if (!b) {
          // Priced again: seats taken or a price changed since the quote send nothing.
          const again = await price(conn, r);
          if ("state" in again || again.total !== kept.t || again.slot.local !== kept.l) throw new AdapterError("unavailable", "These places or this price changed since the quote; ask for a new one.");
          try {
            b = await rezdy.book({
              ...orderOf(again.m, kept.l, r),
              customer: { ...splitName(customer.name), email: customer.email, ...(customer.phone ? { phone: customer.phone } : {}) },
              ...(note ? { comments: note } : {}),
              resellerReference: ref,
            });
          } catch (e) {
            if (e instanceof Refused && ([E.NOT_ENOUGH_SEATS, E.SESSION_NOT_FOUND, E.MIN_BOOK_AHEAD_START, E.MIN_BOOK_AHEAD_END] as string[]).includes(e.errorCode)) throw new AdapterError("unavailable", "Rezdy has no room for these tickets any more; ask for another time.");
            if (e instanceof Refused) throw bad(`Rezdy refused the booking (${e.errorCode || e.answered}).`);
            throw e;
          }
        }
        const state = STATES[b.status];
        if (state !== "confirmed" && state !== "requested") throw new AdapterError("unavailable", `Rezdy did not take the booking (${b.status}).`);
        // The booking id: Rezdy's order number, tagged for this connection. Nobody else's token opens it.
        const id = kit.refs.mint(conn, "booking", [b.orderNumber]);
        return state === "confirmed" ? { state, id, reference: b.orderNumber } : { state, id };
      },
    });
    return json(200, answer);
  }

  async function bookingOf(conn: Connected, id: string): Promise<Booking> {
    const parts = kit.refs.open(conn, "booking", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    const b = await client(conn.apiKey).booking(parts[0]);
    if (!b) throw new AdapterError("not_found", "Rezdy knows no such booking.");
    return b;
  }

  /** The first item's start, as Rezdy wrote it. */
  const startOf = (b: Booking) => {
    const at = Date.parse(b.items?.[0]?.startTime ?? "");
    return Number.isNaN(at) ? null : at;
  };

  async function bookingState(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const item = b.items?.[0];
    const at = startOf(b);
    const date = typeof item?.startTimeLocal === "string" && /^\d{4}-\d{2}-\d{2} /.test(item.startTimeLocal) ? item.startTimeLocal.slice(0, 10) : null;
    const updated = [b.dateUpdated, b.dateConfirmed, b.dateCreated].map((x) => Date.parse(x ?? "")).find((x) => !Number.isNaN(x));
    return json(200, {
      id,
      state: STATES[b.status],
      reference: b.orderNumber,
      ...(typeof item?.productCode === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(item.productCode) ? { product: item.productCode } : {}),
      ...(date ? { date } : {}),
      ...(at !== null ? { start: isoSeconds(at) } : {}),
      ...(Number.isInteger(item?.totalQuantity) ? { tickets: item!.totalQuantity } : {}),
      ...(updated !== undefined ? { updated_at: isoSeconds(updated) } : {}),
    });
  }

  /**
   * The customer cancels. A started session, or one inside the product's cancellation policy (cancellationPolicyDays),
   * is 409: the customer contacts the business. Rezdy refunds only its own automated payments; BizPlug took none, so
   * no refund is stated.
   */
  async function cancel(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    if (b.status === "CANCELLED" || b.status === "ABANDONED_CART") return json(200, { state: "cancelled" });
    const at = startOf(b);
    const code = b.items?.[0]?.productCode;
    const m = code ? await productOf(conn, code).catch(() => null) : null;
    const cutoff = at === null ? null : at - (m?.cancelDays ?? 0) * 86_400_000;
    if (cutoff === null || cutoff <= kit.now()) throw new AdapterError("unavailable", "This booking can no longer be cancelled here; contact the business.");
    let done: Booking;
    try {
      done = await client(conn.apiKey).cancel(b.orderNumber);
    } catch (e) {
      if (e instanceof Refused) throw new AdapterError("unavailable", "Rezdy did not cancel this booking; contact the business.");
      throw e;
    }
    if (done.status !== "CANCELLED") throw new AdapterError("upstream_unavailable", "Rezdy did not say the booking is cancelled.");
    catalogs.delete(conn.id);
    return json(200, { state: "cancelled" });
  }

  const handle = createActivityApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => void catalogs.delete(conn.id),
    status,
    location,
    products,
    availability,
    quote,
    book,
    bookingState,
    cancel,
  });
  return { handle, cfg, kit, contract: "activity/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "rezdy", create: (env, deps) => createAdapter(env, deps) };
/** The name the shared server (../../server.mts) may import it by. */
export const rezdy = adapter;
