/**
 * The activity/1 adapter for Starter Tours (DRAFT contract: the kit's contracts/activity-1.md).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format, the signed offers). Nothing here needs a database: a connection travels sealed in its own token, a
 * quote in its signed offer, a booking in its id. The one thing remembered is that an offer already became a booking,
 * so that one offer makes one (the kit's placeOnce).
 */
import {
  ACTIVITY_ID,
  ACTIVITY_METHODS,
  AdapterError,
  activityOffers,
  bad,
  cap,
  createActivityApp,
  createKit,
  fromMinor,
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
  ticketCount,
  toMinor,
  zonedTime,
  type ActivityRequest,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, SystemClient, type Company, type Departure, type Tour } from "./system.ts";

/** What the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** The business's Starter Tours API key. */
  apiKey: string;
  /** The business's own booking page. Unset: no booking link is offered. */
  bookingUrl?: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The company and its tours are read again once they are this old. */
const CATALOG_MS = 60_000;
const MAX_REMEMBERED = 2_000;
const MAX_PRODUCTS = 200;
/** Starter Tours's booking states in activity/1's. */
const STATES: Record<string, string> = { pending: "requested", confirmed: "confirmed", declined: "declined", cancelled: "cancelled", completed: "completed", no_show: "no_show" };

type Catalog = { company: Company; tours: Tour[] };
type Slot = { date: string; start?: string; local_time?: string; available: boolean; reason?: string; remaining: number | null; prices?: { category: string; price: number | null }[]; time: string | null };
/** What an offer keeps, sealed, for the booking: the departure's local time and the total signed. */
type Kept = { time: string | null; total: number };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = activityOffers(kit);
  const client = (conn: { apiKey: string }) => new SystemClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  // ---------- what the booking system says about an account ----------

  /** The company and the tours activity/1 can offer: ids it allows, at least one ticket type; the first 200. */
  async function readCatalog(conn: { apiKey: string }): Promise<Catalog> {
    const system = client(conn);
    const [company, tours] = await Promise.all([system.company(), system.tours()]);
    const ok = (t: Tour) => ACTIVITY_ID.test(t.id) && plain(t.name, 120) && t.ticket_types.length > 0 && [...t.ticket_types, ...t.extras].every((x) => ACTIVITY_ID.test(x.id));
    return { company, tours: tours.filter(ok).slice(0, MAX_PRODUCTS) };
  }

  /** Read once a minute for each connection, in this process's memory only; a reading that failed is not kept. */
  const catalogs = new Map<string, { at: number; value: Promise<Catalog> }>();
  function keep(id: string, value: Promise<Catalog>) {
    catalogs.delete(id);
    if (catalogs.size >= MAX_REMEMBERED) catalogs.delete(catalogs.keys().next().value!);
    catalogs.set(id, { at: kit.now(), value });
    value.catch(() => catalogs.get(id)?.value === value && catalogs.delete(id));
    return value;
  }
  function catalogOf(conn: Connected): Promise<Catalog> {
    const hit = catalogs.get(conn.id);
    return hit && kit.now() - hit.at < CATALOG_MS ? hit.value : keep(conn.id, readCatalog(conn));
  }

  const labelOf = (c: Catalog) => cap(`Starter Tours: ${plain(c.company.name, 60) || "account"} (${c.tours.length} tour${c.tours.length === 1 ? "" : "s"})`, 120);
  /** How a tour is booked: at once when Starter Tours confirms it, as a request when the business does; or on its page. */
  const methodsOf = (conn: Connected, t: Tour) => [t.instant_confirmation ? "instant" : "host_confirms", ...(conn.bookingUrl ? ["partner_link"] : [])];
  const cancellationOf = (t: Tour) =>
    Number.isInteger(t.free_cancellation_hours) && (t.free_cancellation_hours as number) > 0
      ? { summary: `Free cancellation up to ${t.free_cancellation_hours} hours before the start.`, refund_schedule: [{ hours_before_start: t.free_cancellation_hours as number, refund_percent: 100 }] }
      : undefined;

  /** A departure as an activity/1 slot: its start in UTC and in local time, and whether it can still be booked. */
  function slotOf(d: Departure, company: Company): Slot | null {
    const at = d.time ? zonedTime(d.date, d.time, company.timezone) : NaN;
    if (d.time && (Number.isNaN(at) || !/^\d{2}:\d{2}$/.test(d.time))) return null;
    const late = d.time !== null && at <= kit.now();
    const available = d.status === "open" && d.seats_left !== 0 && !late;
    const prices = Object.entries(d.prices).filter(([c]) => ACTIVITY_ID.test(c)).map(([category, p]) => ({ category, price: toMinor(p, company.currency) }));
    return {
      date: d.date,
      ...(d.time ? { start: isoSeconds(at), local_time: d.time } : {}),
      available,
      ...(available ? {} : { reason: d.status === "closed" ? "closed" : late ? "too_soon" : "sold_out" }),
      remaining: d.seats_left,
      ...(prices.length ? { prices } : {}),
      time: d.time,
    };
  }
  async function slotsOf(conn: Connected, c: Catalog, tour: Tour, from: string, to: string): Promise<Slot[]> {
    const list = await client(conn).departures(tour.id, from, to);
    return list.map((d) => slotOf(d, c.company)).filter((s): s is Slot => s !== null && s.date >= from && s.date <= to);
  }

  // ---------- connecting ----------

  /** activity/1 §1, `fields`: the business's API key, checked with the booking system before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Tours API key is required.");
    let bookingUrl: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      const page = publicHttps(f.booking_url, 500);
      if (!page) throw bad("booking_url must be an https address, without a port, a user name or a password.");
      bookingUrl = page.toString();
    }
    let found: Catalog;
    try {
      found = await readCatalog({ apiKey });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter Tours does not know this API key.");
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(found.company.currency)) throw bad(`This account's prices are in ${plain(found.company.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!isTimeZone(found.company.timezone)) throw bad("This account has no time zone BizPlug can read.");
    if (!found.tours.length) throw bad("This Starter Tours account has no tour to offer.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey, ...(bookingUrl ? { bookingUrl } : {}) };
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  async function status(conn: Connected) {
    const c = await catalogOf(conn);
    return json(200, { ok: c.tours.length > 0, label: labelOf(c), items: c.tours.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const { company, tours } = await catalogOf(conn);
    const methods = new Set(tours.flatMap((t) => methodsOf(conn, t)));
    const website = publicHttps(company.website)?.toString();
    return json(200, {
      id: cap(company.id, 64),
      name: plain(company.name, 120) || "Tours",
      currency: company.currency,
      timezone: company.timezone,
      ...(plain(company.phone, 40) ? { phone: plain(company.phone, 40) } : {}),
      ...(website ? { website } : {}),
      methods: ACTIVITY_METHODS.filter((m) => methods.has(m)),
    });
  }

  /** activity/1 §5. Names and descriptions are plain text; a price that cannot be passed on exactly is null. */
  async function products(conn: Connected) {
    const { company, tours } = await catalogOf(conn);
    const money = (v: unknown) => toMinor(v, company.currency);
    return json(200, {
      currency: company.currency,
      minor_unit: true,
      prices_include_tax: true,
      products: tours.map((t) => ({
        id: t.id,
        title: plain(t.name, 120),
        ...(plain(t.description, 2000) ? { description: plain(t.description, 2000) } : {}),
        ...(Number.isInteger(t.duration_minutes) && (t.duration_minutes as number) > 0 ? { duration_minutes: t.duration_minutes } : {}),
        timed: t.start_times.length > 0,
        ...(plain(t.meeting_point, 120) ? { meeting_point: { name: plain(t.meeting_point, 120) } } : {}),
        ticket_categories: t.ticket_types.map((x) => ({
          id: x.id,
          name: plain(x.name, 80) || x.id,
          ...(Number.isInteger(x.min_age) ? { min_age: x.min_age } : {}),
          ...(Number.isInteger(x.max_age) ? { max_age: x.max_age } : {}),
          price: money(x.price),
        })),
        ...(Number.isInteger(t.max_group) && (t.max_group as number) > 0 ? { max_tickets: t.max_group } : {}),
        ...(t.extras.length ? { extras: t.extras.map((x) => ({ id: x.id, name: plain(x.name, 80) || x.id, price: money(x.price), per: x.per })) } : {}),
        ...(cancellationOf(t) ? { cancellation: cancellationOf(t) } : {}),
      })),
    });
  }

  /** activity/1 §6: one entry per departure on the days asked, in order. Indicative: only the quote counts. */
  async function availability(conn: Connected, url: URL) {
    const r = readActivityRange(url, kit.now());
    const c = await catalogOf(conn);
    const tour = c.tours.find((t) => t.id === r.product);
    if (!tour) throw new AdapterError("not_found", "No such product on this connection.");
    const slots = (await slotsOf(conn, c, tour, r.from, r.to)).map(({ time: _, ...s }) => s);
    return json(200, { product: tour.id, timezone: c.company.timezone, currency: c.company.currency, minor_unit: true, slots });
  }

  // ---------- quote ----------

  type Refusal = { state: "unavailable" | "unknown"; reason: string; remaining?: number | null; alternatives?: { date: string; start?: string }[] };

  /** activity/1 §7: the price of exactly these tickets on this departure, signed; or why there is none. */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readActivityRequest(body, kit.now());
    const c = await catalogOf(conn);
    const refuse = (x: Refusal) => json(200, x);
    const tour = c.tours.find((t) => t.id === r.product);
    if (!tour) return refuse({ state: "unavailable", reason: "unknown_product" });
    if (tour.start_times.length && !r.start) throw bad("start is required for this product: one from /v1/availability.");
    if (!tour.start_times.length && r.start) throw bad("This product is sold for the whole day: leave start out.");
    const types = new Map(tour.ticket_types.map((x) => [x.id, x]));
    const extras = new Map(tour.extras.map((x) => [x.id, x]));
    if (r.tickets.some((t) => !types.has(t.category))) return refuse({ state: "unavailable", reason: "unknown_category" });
    if (r.extras?.some((x) => !extras.has(x.id))) return refuse({ state: "unavailable", reason: "unknown_extra" });
    const count = ticketCount(r);
    if (Number.isInteger(tour.max_group) && count > (tour.max_group as number)) return refuse({ state: "unavailable", reason: "too_many_tickets" });

    const slots = await slotsOf(conn, c, tour, r.date, r.date);
    const slot = slots.find((s) => (s.start ?? null) === (r.start ?? null));
    const alternatives = () => slots.filter((s) => s !== slot && s.available && (s.remaining === null || s.remaining >= count)).slice(0, 3).map((s) => ({ date: s.date, ...(s.start ? { start: s.start } : {}) }));
    if (!slot) return refuse({ state: "unavailable", reason: "closed", alternatives: alternatives() });
    if (!slot.available) return refuse({ state: "unavailable", reason: slot.reason!, remaining: slot.remaining, alternatives: alternatives() });
    if (slot.remaining !== null && slot.remaining < count) return refuse({ state: "unavailable", reason: "not_enough_places", remaining: slot.remaining, alternatives: alternatives() });

    // Each line exact, or no quote: an amount is never rounded or guessed. The departure's own price comes first.
    const lines = r.tickets.map((t) => {
      const unit = slot.prices?.find((p) => p.category === t.category)?.price ?? toMinor(types.get(t.category)!.price, c.company.currency);
      return { category: t.category, name: plain(types.get(t.category)!.name, 80) || t.category, quantity: t.quantity, unit_price: unit, total: unit === null ? null : unit * t.quantity };
    });
    const extraLines = (r.extras ?? []).map((x) => {
      const unit = toMinor(extras.get(x.id)!.price, c.company.currency);
      return { id: x.id, name: plain(extras.get(x.id)!.name, 80) || x.id, quantity: x.quantity, unit_price: unit, total: unit === null ? null : unit * x.quantity };
    });
    if ([...lines, ...extraLines].some((l) => l.total === null)) return refuse({ state: "unavailable", reason: "no_price" });
    const total = [...lines, ...extraLines].reduce((n, l) => n + (l.total as number), 0);

    const draft = offers.draft(conn, r, { keep: { time: slot.time, total } satisfies Kept });
    let link: string | undefined;
    if (conn.bookingUrl) {
      // The business's own page, with the tour in its address, behind a link only this adapter can make.
      const page = new URL(conn.bookingUrl);
      for (const [k, v] of Object.entries({ tour: tour.id, date: r.date, time: slot.time ?? "", tickets: count })) page.searchParams.set(k, String(v));
      link = kit.links.mint(conn, page.toString(), Date.parse(draft.valid_until as string) + 24 * 3600_000);
    }
    const offer = {
      ...draft,
      availability: { available: true, remaining: slot.remaining },
      activity: {
        product: { id: tour.id, title: plain(tour.name, 120) },
        date: r.date,
        ...(slot.start ? { start: slot.start, local_time: slot.local_time } : {}),
        timezone: c.company.timezone,
        ...(Number.isInteger(tour.duration_minutes) && (tour.duration_minutes as number) > 0 ? { duration_minutes: tour.duration_minutes } : {}),
        ...(plain(tour.meeting_point, 120) ? { meeting_point: { name: plain(tour.meeting_point, 120) } } : {}),
      },
      lines,
      ...(extraLines.length ? { extras: extraLines } : {}),
      price: { currency: c.company.currency, minor_unit: true, exact: true, tax_included: true, subtotal: total, charges: [], discounts: [], taxes: [], total },
      ...(cancellationOf(tour) ? { cancellation: cancellationOf(tour) } : {}),
      booking: { methods: methodsOf(conn, tour), payment: "at_business", ...(link ? { direct_booking_url: link } : {}) },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  // ---------- booking ----------

  /** activity/1 §8: a signed quote booked once, however often the call is repeated and on whichever instance. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = readActivityMethod(body, ACTIVITY_METHODS);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, kept, key } = offers.read<Kept>(conn, body.offer);
    const r: ActivityRequest = readActivityRequest(body, kit.now());
    if (!offers.same(offer, r)) throw bad("The product, date, start or tickets are not the ones quoted.");
    const booking = offer.booking as { methods: string[]; direct_booking_url?: string };
    if (!booking.methods.includes(method)) throw bad(`This quote cannot be booked by ${method}.`);
    if (method === "partner_link") {
      if (offers.expired(offer)) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: booking.direct_booking_url });
    }
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const currency = (offer.price as { currency: string }).currency;
    const system = client(conn);
    // Sent with the booking and made from the offer: a booking whose answer was lost is found by it, not made twice.
    const ref = `bizplug-${key}`;
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        let b = await system.findByRef(ref);
        if (!b) {
          try {
            b = await system.book({
              tour: r.product,
              date: r.date,
              time: kept.time,
              tickets: r.tickets.map((t) => ({ type: t.category, quantity: t.quantity })),
              extras: r.extras ?? [],
              contact: customer,
              note,
              total: fromMinor(kept.total, currency),
              external_ref: ref,
            });
          } catch (e) {
            // A refusal made nothing: the kit gives the offer back. Anything else may have made a booking.
            if (e instanceof Refused && (e.answered === 409 || e.answered === 422)) throw new AdapterError("unavailable", "These places or this price changed since the quote; ask for a new one.");
            if (e instanceof Refused) throw bad(`Starter Tours refused the booking (${e.answered}).`);
            throw e;
          }
        }
        const state = STATES[b.status];
        if (state !== "confirmed" && state !== "requested") throw new AdapterError("unavailable", "Starter Tours did not take the booking.");
        // The booking id: Starter Tours's own id, tagged for this connection. Nobody else's token opens it.
        const id = kit.refs.mint(conn, "booking", [b.id]);
        return state === "confirmed" ? { state, id, reference: cap(plain(b.reference, 64) || b.id, 64) } : { state, id };
      },
    });
    return json(200, answer);
  }

  /** Starter Tours's id inside a booking id this adapter made for this connection. */
  function systemIdOf(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "booking", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    return parts[0];
  }
  const notFound = (e: unknown) => (e instanceof Refused && e.answered === 404 ? new AdapterError("not_found", "Starter Tours knows no such booking.") : e);

  /** activity/1 §8.1: where a booking stands, as the booking system says it. */
  async function bookingState(conn: Connected, id: string) {
    const b = await client(conn).booking(systemIdOf(conn, id)).catch((e) => Promise.reject(notFound(e)));
    const { company } = await catalogOf(conn);
    const at = b.date && b.time ? zonedTime(b.date, b.time, company.timezone) : NaN;
    const updated = Date.parse(b.updated_at ?? "");
    return json(200, {
      id,
      state: STATES[b.status] ?? "requested",
      ...(plain(b.reference, 64) ? { reference: plain(b.reference, 64) } : {}),
      ...(b.tour && ACTIVITY_ID.test(b.tour) ? { product: b.tour } : {}),
      ...(b.date && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? { date: b.date } : {}),
      ...(!Number.isNaN(at) ? { start: isoSeconds(at) } : {}),
      ...(Number.isInteger(b.people) ? { tickets: b.people } : {}),
      ...(!Number.isNaN(updated) ? { updated_at: isoSeconds(updated) } : {}),
    });
  }

  /** activity/1 §8.2: the customer cancels. Cancelling twice answers the same; past the cut-off is 409. */
  async function cancel(conn: Connected, id: string) {
    const systemId = systemIdOf(conn, id);
    let b;
    try {
      b = await client(conn).cancel(systemId);
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "This booking can no longer be cancelled here; contact the business.");
      throw notFound(e);
    }
    const { company } = await catalogOf(conn);
    const refund = toMinor(b.refund, company.currency);
    return json(200, { state: "cancelled", ...(refund !== null && refund > 0 ? { refund: { amount: refund, currency: company.currency } } : {}) });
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
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
