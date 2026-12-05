/**
 * The rental/1 adapter for Starter Rentals (the DRAFT contract: the kit's contracts/rental-1.md).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format, signed offers). Nothing here needs a database: a connection travels sealed in its own token, a quote
 * in its signed offer, a booking in its id. The one thing remembered is that an offer already became a booking
 * (the kit's placeOnce), so that one offer makes one.
 */
import {
  AdapterError,
  RESOURCE_ID,
  bad,
  cap,
  createKit,
  createRentalApp,
  isoSeconds,
  json,
  localDateTime,
  placeOnce,
  plain,
  priceable,
  readCustomer,
  readNote,
  readRentalAvailability,
  readRentalMethod,
  readRentalRequest,
  rentalOffers,
  rentalRequest,
  toMinor,
  validTimeZone,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, RentalsClient, type Booking, type Branch, type Item, type Shop } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = { apiKey: string };
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** How bookings are made here. Take out what your booking system cannot do (and from the listing's `checkout`). */
const METHODS = ["host_confirms", "instant"] as const;
/** The shop, its branches and items are read again once they are this old. */
const PROFILE_MS = 60_000;
const MAX_REMEMBERED = 2_000;
/** rental/1's resource types; an item of another type is `other`. */
const TYPES = ["desk", "office", "meeting_room", "day_pass", "vehicle", "equipment", "venue", "court", "other"];
/** Starter Rentals's reasons for a rental it will not take, in rental/1's words. */
const REASONS: Record<string, string> = { booked: "booked", closed: "closed", too_short: "too_short", too_long: "too_long", unknown_extra: "extra_not_offered" };
/** Starter Rentals's booking statuses in rental/1's states (§9). */
const STATES: Record<string, string> = { option: "requested", confirmed: "confirmed", declined: "declined", cancelled: "cancelled", out: "in_use", returned: "completed", no_show: "no_show" };
const UNITS = new Set(["hour", "day", "week", "rental"]);

type Profile = { shop: Shop; branches: Branch[]; rentals: Item[]; addons: Item[] };

/** A UTC time as rental/1 writes it (whole minutes), or null. */
const minuteTime = (v: unknown) => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(ms) || ms % 60_000 ? null : isoSeconds(ms);
};

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = rentalOffers(kit);
  const client = (conn: { apiKey: string }) => new RentalsClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  // ---------- what the booking system says about a shop ----------

  async function readProfile(conn: { apiKey: string }): Promise<Profile> {
    const c = client(conn);
    const [shop, branches, items] = await Promise.all([c.shop(), c.branches(), c.items()]);
    const usable = items.filter((x) => RESOURCE_ID.test(x.id) && plain(x.name, 120) && x.stock >= 1);
    return { shop, branches: branches.filter((b) => RESOURCE_ID.test(b.id)).slice(0, 100), rentals: usable.filter((x) => x.kind === "rental").slice(0, 500), addons: usable.filter((x) => x.kind === "addon").slice(0, 50) };
  }

  /** Read once a minute for each connection, in this process's memory only. */
  const profiles = new Map<string, { at: number; p: Profile }>();
  async function profile(conn: Connected, fresh = false): Promise<Profile> {
    const hit = profiles.get(conn.id);
    if (!fresh && hit && kit.now() - hit.at < PROFILE_MS) return hit.p;
    const p = await readProfile(conn);
    profiles.delete(conn.id);
    if (profiles.size >= MAX_REMEMBERED) profiles.delete(profiles.keys().next().value!);
    profiles.set(conn.id, { at: kit.now(), p });
    return p;
  }

  const labelOf = (p: Profile) => cap(`Starter Rentals: ${plain(p.shop.name, 60) || "shop"} (${p.rentals.length} to rent)`, 120);
  const nameOf = (x: Item) => plain(x.name, 120);
  /** The branch asked for, or the first; 400 for an id that is not one of them. */
  function branchFor(p: Profile, id: string | undefined, field = "location"): Branch {
    if (!id) return p.branches[0];
    const b = p.branches.find((x) => x.id === id);
    if (!b) throw bad(`${field} must be an id from /v1/locations.`);
    return b;
  }
  const tooSoon = (p: Profile, startMs: number) => startMs < kit.now() + (p.shop.notice_minutes ?? 0) * 60_000;

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the business's API key, checked with the booking system before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Rentals API key is required.");
    let p: Profile;
    try {
      p = await readProfile({ apiKey });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter Rentals does not know this API key.");
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(p.shop.currency)) throw bad(`This shop's prices are in ${plain(p.shop.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!validTimeZone(p.shop.timezone)) throw bad("This shop has no time zone this adapter knows.");
    if (!p.branches.length) throw bad("This Starter Rentals shop has no branch.");
    if (!p.rentals.length) throw bad("This Starter Rentals shop has nothing to rent.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey };
    profiles.set(conn.id, { at: kit.now(), p });
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(p) });
  }

  // ---------- reading ----------

  /** §1: the Test button. It asks the booking system, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const p = await profile(conn, true);
    return json(200, { ok: p.rentals.length > 0, label: labelOf(p), resources: p.rentals.length, billing: { state: "free" } });
  }

  /** §4: the branches, all in the shop's one time zone and currency. */
  async function locations(conn: Connected) {
    const p = await profile(conn);
    return json(200, {
      locations: p.branches.map((b) => {
        const country = typeof b.country === "string" && /^[A-Z]{2}$/.test(b.country) ? { country: b.country } : {};
        const address = { ...(plain(b.address, 200) ? { line1: plain(b.address, 200) } : {}), ...(plain(b.city, 100) ? { city: plain(b.city, 100) } : {}), ...(plain(b.postal_code, 20) ? { postal_code: plain(b.postal_code, 20) } : {}), ...country };
        return { id: b.id, name: plain(b.name, 120) || "Branch", timezone: p.shop.timezone, currency: p.shop.currency, ...(Object.keys(address).length ? { address } : {}), pickup: true, return: true };
      }),
      methods: METHODS,
      lead_minutes: p.shop.notice_minutes ?? 0,
    });
  }

  /** §5: what can be rented. Rates are indicative; only the quote's price counts. */
  async function resources(conn: Connected, url: URL) {
    const p = await profile(conn);
    branchFor(p, url.searchParams.get("location") ?? undefined);
    const money = (v: unknown) => (v === undefined || v === null ? undefined : toMinor(v, p.shop.currency));
    const extras = p.addons.map((a) => ({ id: a.id, name: nameOf(a), price: money(a.price) ?? null, per: "rental", max_quantity: Math.min(a.stock, 50) }));
    return json(200, {
      currency: p.shop.currency,
      minor_unit: true,
      prices_include_tax: p.shop.prices_include_tax,
      resources: p.rentals.map((x) => {
        const rates = [...(x.hourly !== undefined ? [{ unit: "hour", price: money(x.hourly) ?? null }] : []), ...(x.daily !== undefined ? [{ unit: "day", price: money(x.daily) ?? null }] : [])];
        const deposit = money(x.deposit);
        const description = plain(x.description, 1000);
        return {
          id: x.id,
          // One of a kind is a `resource`; several interchangeable ones a `category`, and the business picks which.
          kind: x.stock === 1 ? "resource" : "category",
          type: TYPES.includes(x.type ?? "") ? x.type : "other",
          name: nameOf(x),
          ...(description ? { description } : {}),
          locations: p.branches.map((b) => b.id),
          quantity: x.stock,
          spans: x.hourly !== undefined ? ["hours", "days"] : ["days"],
          rates,
          deposit: deposit ? { amount: deposit, refundable: true } : null,
          extras,
          available: true,
        };
      }),
    });
  }

  /** §6: what is free in a window, and when it is free when not throughout. */
  async function availability(conn: Connected, url: URL) {
    const a = readRentalAvailability(url, kit.now());
    const p = await profile(conn);
    const branch = branchFor(p, a.location);
    const asked = a.resource ? p.rentals.filter((x) => x.id === a.resource) : p.rentals;
    if (a.resource && !asked.length) throw new AdapterError("not_found", "No such resource on this connection.");
    const rows = await client(conn).availability({ from: a.start, to: a.end, branch: branch.id, quantity: a.quantity, ...(a.resource ? { item: a.resource } : {}) });
    const soon = tooSoon(p, a.startMs);
    const tz = p.shop.timezone;
    const results = asked.map((x) => {
      const row = rows.find((r) => r.item === x.id);
      const reason = soon ? "too_soon" : !row ? "not_rentable" : row.free < a.quantity ? "booked" : null;
      const free = (row?.open ?? []).flatMap((w) => {
        const [s, e] = [minuteTime(w.from), minuteTime(w.to)];
        return s && e && s < e ? [{ start: s, end: e, local_start: localDateTime(Date.parse(s), tz), local_end: localDateTime(Date.parse(e), tz) }] : [];
      });
      return { resource: x.id, location: branch.id, timezone: tz, available: !reason, ...(reason ? { reason } : {}), ...(row ? { quantity_available: Math.max(0, row.free) } : {}), ...(reason === "booked" && free.length ? { free } : {}) };
    });
    return json(200, { start: a.start, end: a.end, quantity: a.quantity, results });
  }

  /**
   * §7: the binding price of one rental, signed. Nothing is written anywhere: what /v1/book needs again is in the
   * offer itself. The price is the booking system's own, never one added up here.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readRentalRequest(body, kit.now());
    const p = await profile(conn);
    const unavailable = (reason: string) => json(200, { state: "unavailable", reason });
    const product = p.rentals.find((x) => x.id === r.resource);
    if (!product) return unavailable("unknown_resource");
    if (r.extras.some((e) => !p.addons.some((a) => a.id === e.id))) return unavailable("unknown_extra");
    const branch = branchFor(p, r.location);
    const back = branchFor(p, r.return_location ?? branch.id, "return_location");
    // Starter Rentals has no one-way rentals: a rental ends where it starts.
    if (back.id !== branch.id) return unavailable("one_way_not_offered");
    if (tooSoon(p, r.startMs)) return unavailable("too_soon");
    if (!priceable(p.shop.currency)) return json(200, { state: "unknown", reason: "The shop's currency cannot be priced exactly." });

    const priced = await client(conn).quote({ item: product.id, from: r.start, to: r.end, quantity: r.quantity, extras: r.extras.map((e) => ({ item: e.id, quantity: e.quantity })), branch: branch.id });
    if (!priced.available) return unavailable(REASONS[priced.reason] ?? "booked");

    // Every line and the total exact, and the lines adding up to the total, or no quote at all: never rounded or guessed.
    const cur = p.shop.currency;
    const lines = priced.lines.map((l) => {
      const unit = typeof l.unit === "string" && UNITS.has(l.unit) && Number.isInteger(l.units) && (l.units as number) >= 1 ? { unit: l.unit, units: l.units } : {};
      const each = l.unit_price === undefined ? undefined : toMinor(l.unit_price, cur);
      return { kind: l.item === product.id ? "rental" : "extra", id: l.item, label: cap(plain(l.label, 200), 200), ...unit, quantity: l.quantity, ...(each !== undefined && each !== null ? { unit_price: each } : {}), total: toMinor(l.total, cur) };
    });
    const total = toMinor(priced.total, cur);
    const subtotal = lines.reduce((n, l) => n + (l.total ?? NaN), 0);
    if (!lines.length || total === null || total !== subtotal || lines.some((l) => !RESOURCE_ID.test(l.id) || !l.label || l.quantity < 1))
      return json(200, { state: "unknown", reason: "Starter Rentals gave a price that cannot be passed on exactly." });

    const deposit = (toMinor(product.deposit ?? 0, cur) ?? 0) * r.quantity;
    const where = { id: branch.id, name: plain(branch.name, 120) || "Branch" };
    const offer = {
      // What the contract fixes about an offer (who signs, for which listing, until when, the rental asked) is the kit's.
      ...offers.draft(conn, rentalRequest(r), { keep: branch.id }),
      availability: { available: true },
      rental: {
        resource: { id: product.id, name: nameOf(product), type: TYPES.includes(product.type ?? "") ? product.type : "other" },
        timezone: p.shop.timezone,
        local_start: localDateTime(r.startMs, p.shop.timezone),
        local_end: localDateTime(r.endMs, p.shop.timezone),
        location: where,
        return_location: where,
      },
      lines,
      price: { currency: cur, minor_unit: true, exact: true, tax_included: p.shop.prices_include_tax, ...(p.shop.prices_include_tax ? {} : { taxes_added: true }), subtotal, charges: [], discounts: [], taxes: [], total },
      ...(deposit > 0 ? { deposit: { amount: deposit, currency: cur, refundable: true, collected: "by_business" } } : {}),
      booking: { methods: METHODS, payment: "with_business" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  // ---------- booking ----------

  const stateOf = (b: Booking) => STATES[b.status] ?? "requested";

  /** §8: an option the business confirms (`host_confirms`), or a booking confirmed at once (`instant`). */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = readRentalMethod(body, METHODS);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, kept: branch, key } = offers.read<string>(conn, body.offer);
    const r = readRentalRequest(body, kit.now());
    if (!offers.same(offer, rentalRequest(r))) throw bad("The rental is not the one quoted.");
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const reference = `bizplug-${key}`;
    const c = client(conn);
    const made = (b: Booking) => ({ state: stateOf(b) === "confirmed" ? "confirmed" : "requested", id: kit.refs.mint(conn, "rental", [b.id]) });
    // One offer makes one booking, however often the call is repeated and on whichever instance: a repeat answers
    // what the first call answered.
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A booking an earlier attempt made (its answer lost on the way) is found by its reference, not made twice.
        const earlier = (await c.byReference(reference)).find((b) => b.status !== "cancelled" && b.status !== "declined");
        if (earlier) return made(earlier);
        try {
          const extras = r.extras.map((e) => ({ item: e.id, quantity: e.quantity }));
          return made(await c.book({ item: r.resource, from: r.start, to: r.end, quantity: r.quantity, extras, branch, status: method === "instant" ? "confirmed" : "option", reference, customer, note }));
        } catch (e) {
          // "unavailable" tells placeOnce that certainly nothing was made: the offer may be tried again.
          if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "This is no longer free for that time; ask for another.");
          if (e instanceof Refused && e.answered === 422) throw bad("Starter Rentals refused the booking (422).");
          throw e;
        }
      },
    });
    return json(200, answer);
  }

  /** The booking an id names. Only an id this adapter made for this connection opens. */
  async function bookingOf(conn: Connected, id: string): Promise<Booking> {
    const parts = kit.refs.open(conn, "rental", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    try {
      return await client(conn).booking(parts[0]);
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) throw new AdapterError("not_found", "No such booking on this connection.");
      throw e;
    }
  }

  /** §9, GET: where a booking stands, as the booking system says it. */
  async function bookingState(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const [start, end, updated] = [minuteTime(b.from), minuteTime(b.to), Date.parse(b.updated_at ?? "")];
    return json(200, { id, state: stateOf(b), ...(b.item && RESOURCE_ID.test(b.item) ? { resource: b.item } : {}), ...(start ? { start } : {}), ...(end ? { end } : {}), ...(Number.isNaN(updated) ? {} : { updated_at: isoSeconds(updated) }) });
  }

  /** §9, DELETE: the customer cancels. Idempotent; a rental that has started or ended is the business's to settle. */
  async function cancel(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const state = stateOf(b);
    if (state === "cancelled" || state === "declined") return json(200, { state });
    if (state === "in_use" || state === "completed" || state === "no_show") throw new AdapterError("unavailable", "This rental has started or ended; contact the business.");
    try {
      await client(conn).cancel(b.id);
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "This rental has started or ended; contact the business.");
      throw e;
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createRentalApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => void profiles.delete(conn.id),
    status,
    locations,
    resources,
    availability,
    quote,
    book,
    bookingState,
    cancel,
  });
  return { handle, cfg, kit, contract: "rental/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
