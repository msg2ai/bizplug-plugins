/**
 * The rental/1 adapter for Booqable (DRAFT contract: ../../../kit/contracts/rental-1.md).
 *
 *   locations     GET /locations (not archived, not internal, pickup enabled); the company's time zone and currency
 *                 (GET /companies/current, GET /settings/current) apply to every location.
 *   resources     GET /products: `product_type: rental` products shown in the store are resources (kind `category`:
 *                 Booqable picks the stock item); sales items and services shown in the store are the extras.
 *   availability  GET /inventory_availabilities for exactly [start, end) at a location: `available` units.
 *   quote         GET /item_prices for the resource and its extras over [start, end): Booqable's own price, in cents.
 *   book          POST /orders (`status: draft`, tagged `bizplug-<offer key>`), POST /order_fulfillments
 *                 (`book_product`, which allocates inventory), and for `instant` POST /order_status_transitions to
 *                 `reserved`. A booking an earlier attempt made is found by its tag first.
 *   state         GET /orders/{id}; cancel: POST /order_status_transitions to `canceled`.
 *
 * Booqable writes rental times as the company's wall-clock time with a `Z`; rental/1 sends real UTC. Every time is
 * converted here with the company's time zone (`wall`, `instant`).
 */
import {
  AdapterError, asMinor, bad, cap, createKit, createRentalApp, isoSeconds, json, localDateTime, placeOnce, plain, priceable, publicHttps, readCustomer, readNote,
  readRentalAvailability, readRentalMethod, readRentalRequest, rentalOffers, rentalRequest, validTimeZone, zonedTime,
  type AdapterModule, type Conn, type Env, type FetchLike, type Kv, type RentalRequest,
} from "../../../kit/src/index.ts";
import { BooqableClient, BooqableError, type BqCompany, type BqLocation, type BqOrder, type BqProduct, type BqSettings } from "./booqable.ts";
import { apiRoot, loadConfig } from "./config.ts";
import { connectCompany, TYPES, type Connection } from "./connection.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const PROFILE_TTL_MS = 2 * 60_000;
const MAX_CACHED = 2_000;
const CHUNK = 50;
const RATE_PERIODS = new Set(["hour", "day", "week"]);
const EXTRA_TYPES = new Set(["sales_item", "consumable", "service"]);

/** A UTC instant as Booqable writes rental times: the company's wall-clock time, with a Z. */
export const wall = (ms: number, timeZone: string) => `${localDateTime(ms, timeZone)}:00Z`;
/** A Booqable rental time (`2027-03-12T10:00:00.000000+00:00`, wall-clock) as the UTC instant it is, or NaN. */
export function instant(v: unknown, timeZone: string): number {
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(v) : null;
  return m ? zonedTime(m[1], timeZone) : NaN;
}

type Profile = {
  company: BqCompany;
  timeZone: string;
  currency: string;
  taxIncluded: boolean;
  useTimes: boolean;
  locations: BqLocation[];
  rentals: BqProduct[];
  extras: BqProduct[];
};

/** A product's resource type: a tag that names one (`vehicle`, `meeting-room`), else the connection's. */
const typeOf = (p: BqProduct, fallback: string) => (p.tag_list ?? []).map((t) => t.toLowerCase().replace(/[\s-]+/g, "_")).find((t) => (TYPES as readonly string[]).includes(t)) ?? fallback;

export function createBooqable(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "booqable", tokenPrefix: "bqb" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = rentalOffers(kit);
  const { now } = kit;
  const profiles = new Map<string, { at: number; p: Profile }>();
  const client = (conn: Connected) => new BooqableClient(apiRoot(conn.slug, cfg.booqableDomain), conn.token, kit.fetch);
  const upstream = (e: unknown) => (e instanceof BooqableError ? new AdapterError("upstream_unavailable", `Booqable refused the request (${e.status}).`) : e);

  async function readProfile(conn: Connection): Promise<Profile> {
    const c = new BooqableClient(apiRoot(conn.slug, cfg.booqableDomain), conn.token, kit.fetch);
    const [company, settings, locations, products] = await Promise.all([c.company(), c.settings(), c.locations(), c.products()]).catch((e) => Promise.reject(upstream(e))) as [BqCompany, BqSettings, BqLocation[], BqProduct[]];
    const timeZone = settings.defaults?.timezone || company.default_timezone || "";
    if (!validTimeZone(timeZone)) throw new AdapterError("upstream_unavailable", "Booqable gave no time zone this adapter knows for the company.");
    const shown = products.filter((p) => !p.archived && p.show_in_store !== false && typeof p.id === "string");
    return {
      company,
      timeZone,
      currency: String(company.currency ?? settings.currency?.name ?? "").toUpperCase(),
      taxIncluded: settings.pricing?.tax_strategy === "inclusive",
      useTimes: settings.orders?.use_times !== false,
      locations: locations.filter((l) => !l.archived && l.location_type !== "internal" && l.pickup_enabled !== false),
      rentals: shown.filter((p) => p.product_type === "rental"),
      extras: shown.filter((p) => EXTRA_TYPES.has(String(p.product_type))),
    };
  }

  async function profile(conn: Connected, fresh = false): Promise<Profile> {
    const hit = profiles.get(conn.id);
    if (!fresh && hit && now() - hit.at < PROFILE_TTL_MS && now() >= hit.at) return hit.p;
    const p = await readProfile(conn);
    profiles.delete(conn.id);
    if (profiles.size >= MAX_CACHED) profiles.delete(profiles.keys().next().value!);
    profiles.set(conn.id, { at: now(), p });
    return p;
  }

  const money = (cents: unknown, p: Profile) => asMinor(cents, p.currency);
  const nameOf = (x: BqProduct) => cap(plain(x.name ?? x.group_name ?? "", 120) || "Rental", 120);

  function extraOf(x: BqProduct, p: Profile) {
    const fixed = x.price_type === "fixed" || x.product_type !== "service";
    const per = fixed ? "rental" : RATE_PERIODS.has(String(x.price_period)) && x.price_period !== "week" ? x.price_period : null;
    return { id: x.id, name: nameOf(x), price: per ? money(x.base_price_in_cents, p) : null, per: per ?? "rental", max_quantity: 50 };
  }

  function resourceOf(x: BqProduct, p: Profile, conn: Connected) {
    const base = money(x.base_price_in_cents, p);
    const rates = x.price_type === "simple" && RATE_PERIODS.has(String(x.price_period)) && base !== null ? [{ unit: x.price_period, price: base }] : [];
    const deposit = money(x.deposit_in_cents, p);
    const image = publicHttps(x.photo_url);
    const description = plain(x.description ?? x.excerpt ?? "", 1000);
    return {
      id: x.id,
      kind: "category",
      type: typeOf(x, conn.resourceType),
      name: nameOf(x),
      ...(description ? { description } : {}),
      ...(image ? { image_urls: [image.toString()] } : {}),
      spans: p.useTimes ? ["hours", "days"] : ["days"],
      rates,
      deposit: deposit ? { amount: deposit, refundable: true } : null,
      extras: p.extras.map((e) => extraOf(e, p)),
      available: true,
    };
  }

  const locationOf = (l: BqLocation, p: Profile) => {
    const country = typeof l.country === "string" && /^[A-Za-z]{2}$/.test(l.country) ? l.country.toUpperCase() : undefined;
    const address = { ...(l.address_line_1 ? { line1: plain(l.address_line_1, 200) } : {}), ...(l.address_line_2 ? { line2: plain(l.address_line_2, 200) } : {}), ...(l.city ? { city: plain(l.city, 100) } : {}), ...(l.zipcode ? { postal_code: plain(l.zipcode, 20) } : {}), ...(country ? { country } : {}) };
    return { id: l.id, name: cap(plain(l.name ?? "", 120) || "Location", 120), timezone: p.timeZone, currency: p.currency, ...(Object.keys(address).length ? { address } : {}), pickup: true, return: true };
  };

  /** The location asked for, or the first one; 400 for an id that is not one of them. */
  function locationFor(p: Profile, id: string | undefined, field = "location"): BqLocation {
    if (!p.locations.length) throw new AdapterError("upstream_unavailable", "This Booqable company has no rental location.");
    if (!id) return p.locations[0];
    const l = p.locations.find((x) => x.id === id);
    if (!l) throw bad(`${field} must be an id from /v1/locations.`);
    return l;
  }

  /** Units free for exactly [start, end) at a location, per item; items Booqable does not track are absent (unlimited). */
  async function freeUnits(conn: Connected, ids: string[], startMs: number, endMs: number, p: Profile, location: string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const rows = await client(conn).inventory(ids.slice(i, i + CHUNK), wall(startMs, p.timeZone), wall(endMs, p.timeZone), location).catch((e) => Promise.reject(upstream(e)));
      for (const r of rows) if (typeof r.item_id === "string" && Number.isInteger(r.available)) out.set(r.item_id, r.available as number);
    }
    return out;
  }

  async function status(conn: Connected) {
    const p = await profile(conn, true);
    return json(200, { ok: true, label: cap(`Booqable: ${p.company.name ?? conn.companyName} (${p.rentals.length} rental products)`, 120), resources: p.rentals.length, billing: { state: "free" } });
  }

  async function locations(conn: Connected) {
    const p = await profile(conn);
    return json(200, { locations: p.locations.map((l) => locationOf(l, p)), methods: conn.methods, lead_minutes: conn.leadMinutes });
  }

  async function resources(conn: Connected, url: URL) {
    const p = await profile(conn);
    const at = url.searchParams.get("location");
    if (at) locationFor(p, at);
    return json(200, { currency: p.currency, minor_unit: true, prices_include_tax: p.taxIncluded, resources: p.rentals.slice(0, 500).map((x) => resourceOf(x, p, conn)) });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readRentalAvailability(url, now());
    const p = await profile(conn);
    const loc = locationFor(p, a.location);
    const asked = a.resource ? p.rentals.filter((x) => x.id === a.resource) : p.rentals;
    if (a.resource && !asked.length) throw new AdapterError("not_found", "No such resource on this connection.");
    const free = await freeUnits(conn, asked.map((x) => x.id), a.startMs, a.endMs, p, loc.id);
    const tooSoon = a.startMs < now() + conn.leadMinutes * 60_000;
    const results = asked.map((x) => {
      const n = free.get(x.id);
      const reason = tooSoon ? "too_soon" : n !== undefined && n < a.quantity ? "booked" : null;
      return { resource: x.id, location: loc.id, timezone: p.timeZone, available: !reason, ...(reason ? { reason } : {}), ...(n !== undefined ? { quantity_available: Math.max(0, n) } : {}) };
    });
    return json(200, { start: a.start, end: a.end, quantity: a.quantity, results });
  }

  type Found = { p: Profile; r: ReturnType<typeof readRentalRequest>; product: BqProduct; extras: BqProduct[]; loc: BqLocation; ret: BqLocation };

  /** The rental asked for, read against the catalogue: 400 for what is not in it, `null` reasons for what cannot be quoted. */
  async function understand(conn: Connected, body: Record<string, unknown>): Promise<Found | { reason: string }> {
    const r = readRentalRequest(body, now());
    const p = await profile(conn);
    const product = p.rentals.find((x) => x.id === r.resource);
    if (!product) return { reason: "unknown_resource" };
    const extras: BqProduct[] = [];
    for (const e of r.extras) {
      const x = p.extras.find((y) => y.id === e.id);
      if (!x) return { reason: "unknown_extra" };
      extras.push(x);
    }
    const loc = locationFor(p, r.location);
    const ret = locationFor(p, r.return_location ?? loc.id, "return_location");
    return { p, r, product, extras, loc, ret };
  }

  /** Up to three other rental products of the same type free for the same range. */
  async function alternatives(conn: Connected, f: Found) {
    const others = f.p.rentals.filter((x) => x.id !== f.product.id && typeOf(x, conn.resourceType) === typeOf(f.product, conn.resourceType)).slice(0, 20);
    if (!others.length) return [];
    const free = await freeUnits(conn, others.map((x) => x.id), f.r.startMs, f.r.endMs, f.p, f.loc.id);
    return others.filter((x) => (free.get(x.id) ?? Infinity) >= f.r.quantity).slice(0, 3).map((x) => ({ resource: x.id, start: f.r.start, end: f.r.end }));
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const f = await understand(conn, body);
    if ("reason" in f) return json(200, { state: "unavailable", reason: f.reason });
    const { p, r, product, extras, loc, ret } = f;
    if (r.startMs < now() + conn.leadMinutes * 60_000) return json(200, { state: "unavailable", reason: "too_soon" });
    const free = await freeUnits(conn, [product.id, ...extras.map((x) => x.id)], r.startMs, r.endMs, p, loc.id);
    if ((free.get(product.id) ?? Infinity) < r.quantity) return json(200, { state: "unavailable", reason: "booked", alternatives: await alternatives(conn, f) });
    if (r.extras.some((e) => (free.get(e.id) ?? Infinity) < e.quantity)) return json(200, { state: "unavailable", reason: "extra_not_offered" });
    if (!priceable(p.currency)) return json(200, { state: "unknown", reason: "The company's currency cannot be priced exactly." });
    const prices = await client(conn).prices([product.id, ...extras.map((x) => x.id)], wall(r.startMs, p.timeZone), wall(r.endMs, p.timeZone)).catch((e) => Promise.reject(upstream(e)));
    const priceOf = (id: string) => prices.find((x) => x.item_id === id);
    const lines: Record<string, unknown>[] = [];
    for (const [x, quantity, kind] of [[product, r.quantity, "rental"], ...extras.map((x, i) => [x, r.extras[i].quantity, "extra"] as const)] as [BqProduct, number, string][]) {
      const ip = priceOf(x.id);
      const each = money(ip?.price_each_in_cents, p);
      if (each === null || each < 0) return json(200, { state: "unknown", reason: `Booqable gave no exact price for ${nameOf(x)}.` });
      const label = cap(`${nameOf(x)}${ip?.charge_label ? `, ${plain(ip.charge_label, 40)}` : ""}`, 200);
      lines.push({ kind, id: x.id, label, quantity, unit_price: each, total: each * quantity });
    }
    const subtotal = lines.reduce((n, l) => n + (l.total as number), 0);
    const deposit = [[product, r.quantity] as const, ...extras.map((x, i) => [x, r.extras[i].quantity] as const)].reduce((n, [x, q]) => n + (money(x.deposit_in_cents, p) ?? 0) * q, 0);
    const offer = {
      ...offers.draft(conn, rentalRequest(r) as RentalRequest, { keep: [loc.id, ret.id] }),
      availability: { available: true },
      rental: {
        resource: { id: product.id, name: nameOf(product), type: typeOf(product, conn.resourceType) },
        timezone: p.timeZone,
        local_start: localDateTime(r.startMs, p.timeZone),
        local_end: localDateTime(r.endMs, p.timeZone),
        location: { id: loc.id, name: locationOf(loc, p).name },
        return_location: { id: ret.id, name: locationOf(ret, p).name },
      },
      lines,
      price: { currency: p.currency, minor_unit: true, exact: true, tax_included: p.taxIncluded, ...(p.taxIncluded ? {} : { taxes_added: true }), subtotal, charges: [], discounts: [], taxes: [], total: subtotal },
      ...(deposit > 0 ? { deposit: { amount: deposit, currency: p.currency, refundable: true, collected: "by_business" } } : {}),
      booking: { methods: conn.methods, payment: "with_business" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** Booqable's order status in rental/1's states. */
  const STATES: Record<string, string> = { new: "requested", draft: "requested", concept: "requested", reserved: "confirmed", started: "in_use", stopped: "completed", archived: "completed", canceled: "cancelled" };
  const stateOf = (o: BqOrder) => STATES[String(o.status)] ?? "requested";

  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = readRentalMethod(body, conn.methods);
    const { offer, kept, key } = offers.read<[string, string]>(conn, body.offer);
    const r = readRentalRequest(body, now());
    if (!offers.same(offer, rentalRequest(r))) throw bad("The rental is not the one quoted.");
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const tag = `bizplug-${key}`;
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const made = (o: BqOrder) => ({ state: method === "instant" && o.status === "reserved" ? "confirmed" : "requested", id: kit.refs.mint(conn, "rental", [o.id]) });
        // An order an earlier attempt made (its answer lost) is found by its tag, not made twice. One with its
        // products booked is the booking; one without (the answer to POST /orders was lost) gets them now.
        const earlier = (await c.ordersTagged(tag).catch((e) => Promise.reject(upstream(e)))).find((o) => o.status !== "canceled");
        if (earlier && (earlier.item_count ?? 0) > 0 && (method !== "instant" || earlier.status !== "draft")) return made(earlier);
        const p = await profile(conn, true);
        const product = p.rentals.find((x) => x.id === r.resource);
        if (!product) throw new AdapterError("unavailable", "This product is no longer rented out; ask for another.");
        const [locId, retId] = kept;
        const booked = Boolean(earlier && (earlier.item_count ?? 0) > 0);
        if (!booked) {
          const free = await freeUnits(conn, [product.id, ...r.extras.map((e) => e.id)], r.startMs, r.endMs, p, locId);
          if ((free.get(product.id) ?? Infinity) < r.quantity || r.extras.some((e) => (free.get(e.id) ?? Infinity) < e.quantity)) throw new AdapterError("unavailable", "This is no longer free for that time; ask for another.");
        }
        let order: BqOrder;
        try {
          if (earlier) order = earlier;
          else {
            const known = (await c.customersByEmail(customer.email)).find((x) => (x.email ?? "").toLowerCase() === customer.email.toLowerCase());
            const who = known ?? (await c.createCustomer({ name: customer.name, email: customer.email }));
            order = await c.createOrder({ starts_at: wall(r.startMs, p.timeZone), stops_at: wall(r.endMs, p.timeZone), customer_id: who.id, start_location_id: locId, stop_location_id: retId, status: "draft", tag_list: ["bizplug", tag] });
          }
        } catch (e) {
          if (e instanceof BooqableError && e.status === 422) throw bad("Booqable refused the order (422).");
          throw upstream(e);
        }
        const withdraw = () => c.transition(order.id, String(order.status ?? "draft"), "canceled").catch(() => undefined);
        try {
          if (!booked) await c.fulfil(order.id, [{ action: "book_product", mode: "create_new", product_id: product.id, quantity: r.quantity }, ...r.extras.map((e) => ({ action: "book_product", mode: "create_new", product_id: e.id, quantity: e.quantity }))]);
          if (method === "instant") await c.transition(order.id, String(order.status ?? "draft"), "reserved");
        } catch (e) {
          // Nothing half-made is left behind: the draft is cancelled, and a shortage is a 409 the customer can act on.
          await withdraw();
          if (e instanceof BooqableError && e.status === 422 && e.codes.includes("items_not_available")) throw new AdapterError("unavailable", "This is no longer free for that time; ask for another.");
          if (e instanceof BooqableError && e.status === 422) throw bad("Booqable refused the booking (422).");
          throw upstream(e);
        }
        const text = cap([`Booked through BizPlug for ${customer.name}`, customer.email, customer.phone ? `Tel. ${customer.phone}` : "", note].filter(Boolean).join(" - "), 1000);
        await c.note(order.id, text).catch(() => console.error(`${cfg.name}: the booking's note could not be added`));
        return made({ ...order, status: method === "instant" ? "reserved" : "draft" });
      },
    });
    profiles.delete(conn.id);
    return json(200, answer);
  }

  async function orderOf(conn: Connected, id: string): Promise<BqOrder | null> {
    const parts = kit.refs.open(conn, "rental", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    try {
      return await client(conn).order(parts[0]);
    } catch (e) {
      if (e instanceof BooqableError && e.status === 404) return null;
      throw upstream(e);
    }
  }

  async function bookingState(conn: Connected, id: string) {
    const o = await orderOf(conn, id);
    if (!o) return json(200, { id, state: "cancelled" });
    const p = await profile(conn);
    const s = instant(o.starts_at, p.timeZone);
    const e = instant(o.stops_at, p.timeZone);
    const updated = typeof o.updated_at === "string" ? Date.parse(o.updated_at) : NaN;
    return json(200, { id, state: stateOf(o), ...(Number.isNaN(s) ? {} : { start: isoSeconds(s) }), ...(Number.isNaN(e) ? {} : { end: isoSeconds(e) }), ...(Number.isNaN(updated) ? {} : { updated_at: isoSeconds(updated) }) });
  }

  async function cancel(conn: Connected, id: string) {
    const o = await orderOf(conn, id);
    const state = o ? stateOf(o) : "cancelled";
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state === "in_use" || state === "completed") throw new AdapterError("unavailable", "This rental has started or ended; contact the business.");
    try {
      await client(conn).transition(o!.id, String(o!.status), "canceled");
    } catch (e) {
      throw upstream(e);
    }
    profiles.delete(conn.id);
    return json(200, { state: "cancelled" });
  }

  const handle = createRentalApp<Connection>(kit, {
    async connect(body) {
      const { conn: made } = await connectCompany(body, cfg.booqableDomain, kit.fetch);
      const conn = { id: kit.tokens.newId(), ...made };
      const p = await profile(conn, true);
      if (!p.rentals.length) throw bad("This Booqable company has no rental product shown in its store: add one first.");
      if (!p.locations.length) throw bad("This Booqable company has no rental location with pickup.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Booqable: ${made.companyName} (${p.rentals.length} rental products)`, 120) });
    },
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

/** The adapter as a server runs it. */
export const booqable: AdapterModule = { id: "booqable", create: (env, deps) => createBooqable(env, deps) };
