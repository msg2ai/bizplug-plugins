/**
 * The activity/1 adapter for Bókun (DRAFT contract: ../../kit/contracts/activity-1.md), over Bókun's OCTO API.
 *
 *   connect       the supplier's own OCTO token (Bókun: Settings, Connectivity, API keys, OCTO enabled), checked with
 *                 GET /supplier and GET /products, sealed into the connection token. Nothing is stored.
 *   products      GET /products (pricing and content capabilities): one activity/1 product per product and option
 *   availability  POST /availability for the option and the days asked: start times, places left, prices per unit
 *   quote         POST /availability with the tickets: OCTO's own price for exactly that selection, signed
 *   book          POST /bookings (a hold, `uuid` made from the offer: OCTO's idempotency key), then
 *                 POST /bookings/{uuid}/confirm with the customer. A retry looks the booking up by that uuid first.
 *   state         GET /bookings/{uuid}; cancel: POST /bookings/{uuid}/cancel
 *
 * Any OCTO supplier system (Ventrata, Peek Pro, Zaui, Xola...) answers the same calls: BOKUN_OCTO_API points the
 * adapter at another one (README: Other OCTO systems).
 */
import { createHash } from "node:crypto";
import { ACTIVITY_METHODS, AdapterError, activityOffers, bad, cap, createActivityApp, createKit, isTimeZone, json, placeOnce, plain, publicHttps, readActivityMethod, readActivityRange, readActivityRequest, readCustomer, readNote, ticketCount, type ActivityRequest, type AdapterModule, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { minorOf, productKey, publicSlot, splitKey, toProduct, toSlot, timed, type Slot } from "./mapping.ts";
import { OctoClient, OctoError, type OctoAvailability, type OctoBooking, type OctoOption, type OctoProduct } from "./octo.ts";

export type Connection = {
  /** The supplier's OCTO token, as given (Bókun: `<token>` or `<token>/<vendorId>`). */
  token: string;
  supplierId: string;
  supplierName: string;
  /** The currency the products are sold in (their `defaultCurrency`); products in another are left out. */
  currency: string;
  /** The supplier's IANA time zone: its first product's `timeZone`. */
  timeZone: string;
  /** The business's own booking page, with {product}, {option}, {date}, {time} and {tickets} to fill in. */
  bookingUrl?: string;
  website?: string;
  phone?: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const PRODUCTS_TTL_MS = 5 * 60_000;
const MAX_CACHED = 2_000;
const MAX_PRODUCTS = 200;
const HOLD_MINUTES = 30;
type Entry = { product: OctoProduct; option: OctoOption; mapped: NonNullable<ReturnType<typeof toProduct>> };
/** What an offer keeps, sealed, for the booking: the OCTO availability id and the total signed. */
type Kept = { a: string; t: number };

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** A booking page filled in for one quote, or null when the result is not a public https address. */
export function fillBookingUrl(template: string, v: { product: string; option: string; date: string; time: string; tickets: number }): string | null {
  const filled = template.replace(/\{(product|option|date|time|tickets)\}/g, (_, k: keyof typeof v) => encodeURIComponent(String(v[k])));
  return publicHttps(filled)?.toString() ?? null;
}

/** The OCTO uuid of the one booking an offer can make on a connection: the same offer always gives the same uuid. */
export function bookingUuid(connectionId: string, offerKey: string): string {
  const h = createHash("sha256").update(`bizplug:${connectionId}:${offerKey}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** OCTO's booking status in activity/1's states. */
const STATES: Record<string, string> = { ON_HOLD: "requested", PENDING: "requested", CONFIRMED: "confirmed", REDEEMED: "completed", REJECTED: "declined", CANCELLED: "cancelled", EXPIRED: "cancelled" };

export function createBokun(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "bokun", tokenPrefix: "bkn" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = activityOffers(kit);
  const { now } = kit;
  const cache = new Map<string, { at: number; entries: Entry[] }>();
  const client = (token: string) => new OctoClient(cfg.octoApi, token, kit.fetch, cfg.octoEnv);
  const upstream = (e: unknown) => (e instanceof OctoError ? new AdapterError("upstream_unavailable", `Bókun refused the request (${e.code}).`) : e);

  /** Every product and option sold in `currency`, mapped; a product with several options gives one product each. */
  function entriesOf(products: OctoProduct[], currency: string): Entry[] {
    const out: Entry[] = [];
    for (const p of Array.isArray(products) ? products : []) {
      if (!p || typeof p.id !== "string" || (p.defaultCurrency && p.defaultCurrency !== currency)) continue;
      const options = (p.options ?? []).filter((o) => o && typeof o.id === "string");
      for (const o of options) {
        const mapped = toProduct(p, o, currency, options.length > 1);
        if (mapped && out.length < MAX_PRODUCTS) out.push({ product: p, option: o, mapped });
      }
    }
    return out;
  }

  async function entries(conn: Connected): Promise<Entry[]> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < PRODUCTS_TTL_MS && now() >= hit.at) return hit.entries;
    const list = entriesOf(await client(conn.token).products().catch((e) => Promise.reject(upstream(e))), conn.currency);
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), entries: list });
    return list;
  }

  const entryOf = async (conn: Connected, id: string) => (await entries(conn)).find((e) => e.mapped.id === id) ?? null;

  /** The methods a product allows: instant when Bókun confirms it at once, host_confirms when the operator does; and the business's page. */
  const methodsOf = (conn: Connected, p: OctoProduct) => [p.instantConfirmation === false ? "host_confirms" : "instant", ...(conn.bookingUrl ? ["partner_link"] : [])];

  async function slotsOf(conn: Connected, e: Entry, from: string, to: string, units?: { id: string; quantity: number }[]): Promise<{ slots: Slot[]; raw: Map<string, OctoAvailability> }> {
    const list = await client(conn.token)
      .availability({ productId: e.product.id, optionId: e.option.id, localDateStart: from, localDateEnd: to, ...(units ? { units } : {}), currency: conn.currency })
      .catch((err) => Promise.reject(upstream(err)));
    const raw = new Map<string, OctoAvailability>();
    const slots: Slot[] = [];
    for (const a of Array.isArray(list) ? list : []) {
      const s = toSlot(a, e.product, conn.currency, now());
      if (!s || s.date < from || s.date > to) continue;
      raw.set(s.availabilityId, a);
      slots.push(s);
    }
    slots.sort((a, b) => (a.date + (a.start ?? "") < b.date + (b.start ?? "") ? -1 : 1));
    return { slots, raw };
  }

  // ---------- reads ----------

  async function status(conn: Connected) {
    const supplier = await client(conn.token).supplier().catch((e) => Promise.reject(upstream(e)));
    const list = await entries(conn);
    return json(200, { ok: true, label: cap(`Bókun: ${plain(supplier?.name, 80) || conn.supplierName} (${list.length} products)`, 120), items: list.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const methods = new Set<string>();
    for (const e of await entries(conn)) for (const m of methodsOf(conn, e.product)) methods.add(m);
    return json(200, {
      id: conn.supplierId,
      name: conn.supplierName,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(conn.phone ? { phone: conn.phone } : {}),
      ...(conn.website ? { website: conn.website } : {}),
      methods: ACTIVITY_METHODS.filter((m) => methods.has(m)),
    });
  }

  const products = async (conn: Connected) => json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: true, products: (await entries(conn)).map((e) => e.mapped) });

  async function availability(conn: Connected, url: URL) {
    const r = readActivityRange(url, now());
    const e = await entryOf(conn, r.product);
    if (!e) throw new AdapterError("not_found", "No such product on this connection.");
    const { slots } = await slotsOf(conn, e, r.from, r.to);
    return json(200, { product: r.product, timezone: e.product.timeZone && isTimeZone(e.product.timeZone) ? e.product.timeZone : conn.timeZone, currency: conn.currency, minor_unit: true, slots: slots.map(publicSlot) });
  }

  // ---------- quote ----------

  type Priced = { e: Entry; slot: Slot; total: number; lines: { category: string; name: string; quantity: number; unit_price: number; total: number }[]; taxes: { label: string; amount: number; included: true }[] };
  type Refusal = { state: "unavailable" | "unknown"; reason: string; remaining?: number | null; alternatives?: { date: string; start?: string }[] };

  /** The tickets asked for, priced by Bókun for exactly that selection; or why not. */
  async function price(conn: Connected, r: ActivityRequest, availabilityId?: string): Promise<Priced | Refusal> {
    const e = await entryOf(conn, r.product);
    if (!e) return { state: "unavailable", reason: "unknown_product" };
    if (timed(e.product) && !r.start) throw bad("start is required for this product: one from /v1/availability.");
    if (!timed(e.product) && r.start) throw bad("This product is sold for the whole day: leave start out.");
    if (r.extras?.length) return { state: "unavailable", reason: "unknown_extra" };
    const units = new Map((e.option.units ?? []).map((u) => [u.id, u]));
    if (r.tickets.some((t) => !units.has(t.category))) return { state: "unavailable", reason: "unknown_category" };
    const count = ticketCount(r);
    const { minUnits, maxUnits } = e.option.restrictions ?? {};
    if (Number.isInteger(minUnits) && count < (minUnits as number)) return { state: "unavailable", reason: "too_few_tickets" };
    if (Number.isInteger(maxUnits) && (maxUnits as number) > 0 && count > (maxUnits as number)) return { state: "unavailable", reason: "too_many_tickets" };
    for (const t of r.tickets) {
      const q = units.get(t.category)!.restrictions ?? {};
      if ((Number.isInteger(q.minQuantity) && t.quantity < (q.minQuantity as number)) || (Number.isInteger(q.maxQuantity) && (q.maxQuantity as number) > 0 && t.quantity > (q.maxQuantity as number))) return { state: "unavailable", reason: t.quantity < (q.minQuantity ?? 0) ? "too_few_tickets" : "too_many_tickets" };
    }
    const { slots, raw } = await slotsOf(conn, e, r.date, r.date, r.tickets.map((t) => ({ id: t.category, quantity: t.quantity })));
    const slot = availabilityId ? slots.find((s) => s.availabilityId === availabilityId) : slots.find((s) => s.date === r.date && (s.start ?? null) === (r.start ?? null));
    const alternatives = () => slots.filter((s) => s.available && s !== slot && (s.remaining === null || s.remaining >= count)).slice(0, 3).map((s) => ({ date: s.date, ...(s.start ? { start: s.start } : {}) }));
    if (!slot) return { state: "unavailable", reason: "closed", alternatives: alternatives() };
    if (!slot.available) return { state: "unavailable", reason: slot.reason ?? "sold_out", remaining: slot.remaining, alternatives: alternatives() };
    if (slot.remaining !== null && slot.remaining < count) return { state: "unavailable", reason: "not_enough_places", remaining: slot.remaining, alternatives: alternatives() };
    const a = raw.get(slot.availabilityId)!;
    const lines = [];
    for (const t of r.tickets) {
      const unit = minorOf((a.unitPricing ?? []).find((x) => x.unitId === t.category), conn.currency);
      if (unit === null) return { state: "unavailable", reason: "no_price" };
      const u = units.get(t.category)!;
      lines.push({ category: t.category, name: e.mapped.ticket_categories.find((c) => c.id === u.id)?.name ?? "Ticket", quantity: t.quantity, unit_price: unit, total: unit * t.quantity });
    }
    const sum = lines.reduce((n, l) => n + l.total, 0);
    // OCTO's `pricing` is the price of the whole selection: it must be what the units add up to, or nothing is signed.
    const total = a.pricing ? minorOf(a.pricing, conn.currency) : sum;
    if (total === null || total !== sum) return { state: "unknown", reason: "Bókun's total for these tickets is not the sum of their prices." };
    const taxes = (a.pricing?.includedTaxes ?? []).map((x) => ({ label: plain(x.name, 60) || "Tax", amount: minorOf({ retail: x.retail as number, currency: conn.currency, currencyPrecision: a.pricing!.currencyPrecision }, conn.currency), included: true as const })).filter((x): x is { label: string; amount: number; included: true } => x.amount !== null);
    return { e, slot, total, lines, taxes };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readActivityRequest(body, now());
    const priced = await price(conn, r);
    if ("state" in priced) return json(200, priced.state === "unknown" ? { state: "unknown", reason: priced.reason } : priced);
    const { e, slot, total, lines, taxes } = priced;
    const methods = methodsOf(conn, e.product);
    const draft = offers.draft(conn, r, { keep: { a: slot.availabilityId, t: total } satisfies Kept });
    let link: string | null = null;
    if (conn.bookingUrl) {
      const target = fillBookingUrl(conn.bookingUrl, { product: e.product.id, option: e.option.id, date: r.date, time: slot.local_time ?? "", tickets: ticketCount(r) });
      if (target) link = kit.links.mint(conn, target, Date.parse(draft.valid_until as string) + 24 * 3600_000);
    }
    const allowed = methods.filter((m) => m !== "partner_link" || link);
    const offer = {
      ...draft,
      availability: { available: true, remaining: slot.remaining },
      activity: {
        product: { id: e.mapped.id, title: e.mapped.title },
        date: r.date,
        ...(slot.start ? { start: slot.start, local_time: slot.local_time } : {}),
        timezone: e.product.timeZone && isTimeZone(e.product.timeZone) ? e.product.timeZone : conn.timeZone,
        ...(e.mapped.duration_minutes ? { duration_minutes: e.mapped.duration_minutes } : {}),
        ...(e.mapped.meeting_point ? { meeting_point: e.mapped.meeting_point } : {}),
      },
      lines,
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: true, subtotal: total, charges: [], discounts: [], taxes, total },
      ...(e.mapped.cancellation ? { cancellation: e.mapped.cancellation } : {}),
      booking: { methods: allowed, payment: allowed.includes("partner_link") && allowed.length === 1 ? "partner_link" : "at_business", ...(link ? { direct_booking_url: link } : {}) },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  // ---------- booking ----------

  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = readActivityMethod(body, ACTIVITY_METHODS);
    const { offer, kept, key } = offers.read<Kept>(conn, body.offer);
    const r = readActivityRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The product, date, start or tickets are not the ones quoted.");
    const booking = offer.booking as { methods: string[]; direct_booking_url?: string };
    if (!booking.methods.includes(method)) throw bad(`This quote cannot be booked by ${method}.`);
    if (method === "partner_link") {
      if (offers.expired(offer)) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: booking.direct_booking_url });
    }
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const uuid = bookingUuid(conn.id, key);
    const octo = client(conn.token);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A booking an earlier attempt made (its answer lost) is found by its uuid, not made twice.
        let b = await octo.booking(uuid).catch((e) => Promise.reject(upstream(e)));
        if (!b) {
          // Priced again for the availability quoted: places taken or a price changed since the quote send nothing.
          const again = await price(conn, r, kept.a);
          if ("state" in again || again.total !== kept.t) throw new AdapterError("unavailable", "These places or this price changed since the quote; ask for a new one.");
          const ids = splitKey(r.product)!;
          try {
            b = await octo.reserve({ uuid, productId: ids.productId, optionId: ids.optionId, availabilityId: kept.a, expirationMinutes: HOLD_MINUTES, ...(note ? { notes: note } : {}), unitItems: r.tickets.flatMap((t) => Array.from({ length: t.quantity }, () => ({ unitId: t.category }))) });
          } catch (e) {
            if (e instanceof OctoError && (e.code === "INVALID_AVAILABILITY_ID" || e.code === "UNPROCESSABLE_ENTITY")) throw new AdapterError("unavailable", "Bókun has no room for these tickets any more; ask for another time.");
            if (e instanceof OctoError) throw new AdapterError("invalid_request", `Bókun refused the booking (${e.code}).`);
            throw e;
          }
        }
        if (b.status === "ON_HOLD") {
          try {
            b = await octo.confirm(uuid, {
              resellerReference: `BIZPLUG-${key}`,
              contact: { fullName: customer.name, emailAddress: customer.email, ...(customer.phone ? { phoneNumber: customer.phone } : {}), ...(note ? { notes: note } : {}) },
              emailReceipt: true,
            });
          } catch (e) {
            // OCTO: INVALID_BOOKING_UUID on confirm can mean the hold expired. Nothing is booked.
            if (e instanceof OctoError && e.code === "INVALID_BOOKING_UUID") throw new AdapterError("unavailable", "The hold on these places ran out; ask for a new quote.");
            throw upstream(e);
          }
        }
        const state = STATES[b.status];
        if (state !== "confirmed" && state !== "requested") throw new AdapterError("unavailable", `Bókun did not take the booking (${b.status}).`);
        const id = kit.refs.mint(conn, "activity", [uuid]);
        return state === "confirmed" ? { state, id, ...(b.supplierReference ? { reference: cap(String(b.supplierReference), 64) } : {}) } : { state, id };
      },
    });
    cache.delete(conn.id);
    return json(200, answer);
  }

  async function bookingOf(conn: Connected, id: string): Promise<{ uuid: string; b: OctoBooking }> {
    const parts = kit.refs.open(conn, "activity", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    const b = await client(conn.token).booking(parts[0]).catch((e) => Promise.reject(upstream(e)));
    if (!b) throw new AdapterError("not_found", "Bókun knows no such booking.");
    return { uuid: parts[0], b };
  }

  async function bookingState(conn: Connected, id: string) {
    const { b } = await bookingOf(conn, id);
    const start = b.availability?.localDateTimeStart;
    const at = typeof start === "string" ? Date.parse(start) : NaN;
    const key = b.productId && b.optionId ? productKey({ id: b.productId }, { id: b.optionId }) : null;
    const updated = [b.utcUpdatedAt, b.utcConfirmedAt].find((x) => typeof x === "string" && !Number.isNaN(Date.parse(x)));
    return json(200, {
      id,
      state: STATES[b.status] ?? "requested",
      ...(b.supplierReference ? { reference: cap(String(b.supplierReference), 64) } : {}),
      ...(key ? { product: key } : {}),
      ...(typeof start === "string" && /^\d{4}-\d{2}-\d{2}/.test(start) ? { date: start.slice(0, 10) } : {}),
      ...(!Number.isNaN(at) ? { start: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z") } : {}),
      ...(Array.isArray(b.unitItems) ? { tickets: b.unitItems.length } : {}),
      ...(updated ? { updated_at: new Date(Date.parse(updated)).toISOString().replace(/\.\d{3}Z$/, "Z") } : {}),
    });
  }

  async function cancel(conn: Connected, id: string) {
    const { uuid, b } = await bookingOf(conn, id);
    const refundOf = (x: OctoBooking) => {
      const amount = x.cancellation?.refund === "FULL" ? minorOf(x.pricing, conn.currency) : null;
      return amount !== null && amount > 0 ? { refund: { amount, currency: conn.currency } } : {};
    };
    if (b.status === "CANCELLED") return json(200, { state: "cancelled", ...refundOf(b) });
    if (b.status === "EXPIRED" || b.status === "REJECTED") return json(200, { state: "cancelled" });
    if (b.status === "REDEEMED" || b.cancellable === false) throw new AdapterError("unavailable", "This booking can no longer be cancelled here; contact the business.");
    let done: OctoBooking;
    try {
      // No `force`: Bókun then cancels only a booking that is fully refundable (its cancellation cut-off not passed).
      done = await client(conn.token).cancel(uuid, "Cancelled by the customer through BizPlug.");
    } catch (e) {
      if (e instanceof OctoError) throw new AdapterError("unavailable", "Bókun did not cancel this booking (past its cancellation cut-off?); contact the business.");
      throw e;
    }
    cache.delete(conn.id);
    return json(200, { state: "cancelled", ...refundOf(done) });
  }

  // ---------- connect ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const token = text(f, "octo_token");
    if (!token || token.length > 500 || /\s/.test(token)) throw bad("A Bókun OCTO token is required.");
    const bookingUrl = text(f, "booking_url");
    if (bookingUrl && (bookingUrl.length > 500 || !fillBookingUrl(bookingUrl, { product: "1", option: "1", date: "2027-01-01", time: "09:00", tickets: 2 }))) throw bad("booking_url must be an https address of your own site.");
    const octo = client(token);
    let supplier, list;
    try {
      supplier = await octo.supplier();
      list = await octo.products();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Bókun refused this OCTO token.");
      if (e instanceof OctoError) throw bad(`Bókun did not accept this OCTO token (${e.code}).`);
      throw e;
    }
    if (!supplier || typeof supplier.id !== "string" || !Array.isArray(list)) throw new AdapterError("upstream_unavailable", "Bókun's answer was not in OCTO's form.");
    const currencies = list.map((p) => p?.defaultCurrency).filter((c): c is string => typeof c === "string");
    const currency = currencies.find((c) => entriesOf(list, c).length) ?? "";
    const mapped = currency ? entriesOf(list, currency) : [];
    if (!mapped.length) throw bad("This Bókun account has no product this adapter can offer: check that the OCTO token sees your experiences, priced in one currency.");
    const timeZone = mapped.map((e) => e.product.timeZone).find(isTimeZone) ?? "UTC";
    const website = publicHttps(supplier.contact?.website)?.toString();
    const phone = plain(supplier.contact?.telephone, 40);
    const conn: Connected = { id: kit.tokens.newId(), token, supplierId: cap(String(supplier.id), 64), supplierName: plain(supplier.name, 80) || "Bókun supplier", currency, timeZone, ...(bookingUrl ? { bookingUrl } : {}), ...(website ? { website } : {}), ...(phone ? { phone } : {}) };
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Bókun: ${conn.supplierName} (${mapped.length} products)`, 120) });
  }

  const handle = createActivityApp<Connection>(kit, {
    connect,
    disconnected: (conn) => void cache.delete(conn.id),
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

/** The adapter as a server runs it. */
export const bokun: AdapterModule = { id: "bokun", create: (env, deps) => createBokun(env, deps) };
