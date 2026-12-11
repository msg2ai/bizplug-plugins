/**
 * The stay/1 adapter for a host's own booking system (the contract: integrations/stay-1.md in
 * msg2ai/bizplug-plugins), one that offers the four calls described in src/client.ts on an address the host gives.
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer. Guests book and pay on the host's own website: the only way to book is the link (`partner_link`), so
 * nothing is ever written to the host's system.
 *
 * Where each answer comes from:
 *   units     the listings call (read again every ten minutes)
 *   calendar  the rates call for the price and minimum stay of each night, the reserved-dates feed for which nights
 *             are taken (the rates may have a row for every day, booked or not)
 *   quote     the quote call: the website's own total (rent, discount, cleaning, taxes), signed as it is
 */
import {
  AdapterError,
  MAX_UNITS,
  bad,
  cap,
  createKit,
  createStayApp,
  dayNumber,
  isoDay,
  json,
  isLocalHost,
  plain,
  priceable,
  publicHttps,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { DirectClient, type Home } from "./client.ts";

/** What the host gave when it connected. Sealed inside the connection token BizPlug holds, kept nowhere else. */
export type Connection = {
  /** The host's booking system API, without a closing slash. */
  apiBase: string;
  /** The host's API key for it. */
  apiKey: string;
  /** The one currency the host prices in. */
  currency: string;
  /** Only these homes (their ids in the host's system). Unset: every active home that says how many it sleeps, the first 50. */
  homes?: number[];
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The currency when the host names none. A quote in any other currency than the connection's is not signed. */
const DEFAULT_CURRENCY = "USD";
/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The homes are read again once they are this old: the list can be large. */
const LISTING_MS = 10 * 60_000;
/** The reserved-dates feed of a home is read again once it is this old (BizPlug caches a calendar for 2 minutes). */
const RESERVED_MS = 2 * 60_000;
/** The key is asked about again for /v1/status once this long has passed. */
const STATUS_MS = 60_000;
const MAX_REMEMBERED = 2_000;
/** At most this many home ids at connect. */
const MAX_NAMED = MAX_UNITS;

/** One home as stay/1 can offer it. */
export type Unit = Home & { sleeps: number };
type Listing = { units: Unit[]; leftOut: { id: number; why: "inactive" | "guests" }[]; missing: number[] };

/**
 * The website's booking page for a stay: the home's page with the dates and guests filled in, in the parameters of
 * the WP Booking System plug-in for WordPress (wpbs-*) and a `guests` count.
 */
export function bookingPage(page: string, stay: { check_in: string; check_out: string; adults: number; children: number }): string | null {
  const url = publicHttps(page, 1000);
  if (!url) return null;
  const [year, month] = stay.check_in.split("-");
  url.searchParams.set("wpbs-start-month", String(Number(month)));
  url.searchParams.set("wpbs-start-year", year);
  url.searchParams.set("wpbs-selection-start", stay.check_in);
  url.searchParams.set("wpbs-selection-end", stay.check_out);
  url.searchParams.set("guests", String(stay.adults + stay.children));
  return url.toString();
}

/** A tax's name as the Quote API writes it ("state", "county", "tourist") as a label. */
const taxLabel = (key: string) => `${key.charAt(0).toUpperCase()}${key.slice(1).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()} tax`;

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (c: { apiBase: string; apiKey: string }) => new DirectClient({ api: c.apiBase, fetch: kit.fetch }, c.apiKey);

  // ---------- what the host's system says ----------

  /** The homes a connection can offer: the named ones, or every active one that says how many it sleeps. */
  async function readListing(api: { apiBase: string; apiKey: string }, only: number[] | undefined): Promise<Listing> {
    const all = await client(api).homes();
    const chosen = only ? only.map((id) => all.find((h) => h.id === id)).filter((h): h is Home => Boolean(h)) : all;
    const missing = only ? only.filter((id) => !all.some((h) => h.id === id)) : [];
    const units: Unit[] = [];
    const leftOut: Listing["leftOut"] = [];
    for (const h of chosen) {
      if (!h.active) leftOut.push({ id: h.id, why: "inactive" });
      // A unit must say how many guests it takes.
      else if (!h.sleeps) leftOut.push({ id: h.id, why: "guests" });
      else if (units.length < MAX_UNITS) units.push({ ...h, sleeps: h.sleeps });
    }
    return { units, leftOut, missing };
  }

  /**
   * Read every ten minutes for each connection, in this process's memory only. BizPlug asks for up to 20 calendars
   * at the same moment: they all wait for the one reading here instead of each making its own.
   */
  const listings = new Map<string, { at: number; value: Promise<Listing> }>();
  function keep(id: string, value: Promise<Listing>) {
    listings.delete(id);
    if (listings.size >= MAX_REMEMBERED) listings.delete(listings.keys().next().value!);
    listings.set(id, { at: kit.now(), value });
    // A reading that failed is not kept: the next call asks again.
    value.catch(() => listings.get(id)?.value === value && listings.delete(id));
    return value;
  }
  function listingOf(conn: Connected, fresh = false): Promise<Listing> {
    const hit = listings.get(conn.id);
    return !fresh && hit && kit.now() - hit.at < LISTING_MS ? hit.value : keep(conn.id, readListing(conn, conn.homes));
  }
  async function unitOf(conn: Connected, unit: string) {
    const found = /^\d{1,9}$/.test(unit) ? (await listingOf(conn)).units.find((u) => String(u.id) === unit) : undefined;
    if (!found) throw new AdapterError("not_found", "No such unit on this connection.");
    return found;
  }

  /** The nights taken in each home's feed, read every two minutes. The feed needs no key: it is kept by system and home. */
  const reservedCache = new Map<string, { at: number; value: Promise<Set<string>> }>();
  function reservedOf(conn: Connected, home: number): Promise<Set<string>> {
    const id = `${conn.apiBase} ${home}`;
    const hit = reservedCache.get(id);
    if (hit && kit.now() - hit.at < RESERVED_MS) return hit.value;
    const value = client(conn)
      .reserved(home)
      .then((stays) => {
        const nights = new Set<string>();
        for (const s of stays) for (let d = dayNumber(s.start); d < dayNumber(s.end); d++) nights.add(isoDay(d));
        return nights;
      });
    reservedCache.delete(id);
    if (reservedCache.size >= MAX_REMEMBERED) reservedCache.delete(reservedCache.keys().next().value!);
    reservedCache.set(id, { at: kit.now(), value });
    value.catch(() => reservedCache.get(id)?.value === value && reservedCache.delete(id));
    return value;
  }

  /** When the key was last seen to work, for each connection: /v1/status asks again after a minute. */
  const checked = new Map<string, number>();
  const labelOf = (l: Listing) => {
    const n = l.units.length;
    const out = l.leftOut.length ? `, ${l.leftOut.length} left out` : "";
    return cap(`Own booking system: ${n} home${n === 1 ? "" : "s"}${out}`, 120);
  };

  // ---------- connecting ----------

  /** The host's API address: https, no user, port, query or fragment; http only on this machine in development. */
  function apiBaseOf(v: string): string | null {
    let u: URL | null = publicHttps(v, 500);
    if (!u && cfg.local) {
      try {
        const x = new URL(v);
        if (x.protocol === "http:" && isLocalHost(x.hostname)) u = x;
      } catch {
        /* not an address */
      }
    }
    return u && !u.search && !u.hash ? `${u.origin}${u.pathname.replace(/\/+$/, "")}` : null;
  }

  /** stay/1 §10, `fields`: the API address and key, checked by reading the homes before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const apiBase = apiBaseOf(text("api_base"));
    if (!apiBase) throw bad("api_base must be the booking system's https API address, such as https://api.example.com/api.");
    const currency = (text("currency") || DEFAULT_CURRENCY).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency) || !priceable(currency)) throw bad("currency must be a three-letter currency code whose amounts can be passed on exactly, such as USD.");
    const apiKey = text("api_key");
    // Printable characters only: the key goes into an address.
    if (!apiKey || apiKey.length > 256 || /[^\x21-\x7e]/.test(apiKey)) throw bad("An API key is required.");
    let homes: number[] | undefined;
    if (text("property_ids")) {
      const parts = text("property_ids").split(/[\s,]+/).filter(Boolean);
      if (parts.length > MAX_NAMED || parts.some((p) => !/^\d{1,9}$/.test(p))) throw bad(`property_ids must be the homes' ids (numbers), at most ${MAX_NAMED}, separated by commas.`);
      homes = [...new Set(parts.map(Number))];
    }
    let found: Listing;
    try {
      found = await readListing({ apiBase, apiKey }, homes);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("The booking system does not accept this API key.");
      if (e instanceof AdapterError && e.code === "upstream_unavailable") throw bad(`The booking system at that address could not be read: ${e.message}`);
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (found.missing.length) throw bad(`There is no home with id ${found.missing.join(", ")}.`);
    if (homes && found.leftOut.length)
      throw bad(`These homes cannot be offered: ${found.leftOut.map((l) => `${l.id} (${l.why === "inactive" ? "not active" : "no guest count"})`).join(", ")}.`);
    if (!found.units.length) throw bad("There is no active home that says how many guests it sleeps.");
    const conn: Connected = { id: kit.tokens.newId(), apiBase, apiKey, currency, ...(homes ? { homes } : {}) };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve(found));
    checked.set(conn.id, kit.now());
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It reads the homes again (at most once a minute), so a key that stopped working shows. */
  async function status(conn: Connected) {
    const due = kit.now() - (checked.get(conn.id) ?? 0) >= STATUS_MS;
    const found = await listingOf(conn, due);
    if (due) {
      if (checked.size >= MAX_REMEMBERED) checked.delete(checked.keys().next().value!);
      checked.set(conn.id, kit.now());
    }
    return json(200, { ok: found.units.length > 0, label: labelOf(found), units: found.units.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Text is plain text. */
  async function units(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, {
      units: found.units.map((u) => ({
        id: String(u.id),
        name: plain(u.name, 120),
        max_guests: u.sleeps,
        ...(u.bedrooms !== undefined ? { bedrooms: u.bedrooms } : {}),
        ...(u.bathrooms !== undefined ? { bathrooms: u.bathrooms } : {}),
        ...(plain(u.summary, 1000) ? { description: plain(u.summary, 1000) } : {}),
        ...(u.photos.length ? { photos: u.photos.slice(0, 20) } : {}),
        ...(u.page ? { url: u.page } : {}),
      })),
    });
  }

  /**
   * stay/1 §5: one entry for every day asked about, in order. A night is open only when the feed does not have it
   * reserved and the rates give it a price.
   */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const unit = await unitOf(conn, range.unit);
    const [rates, taken] = await Promise.all([client(conn).rates(unit.id, range.from, range.to), reservedOf(conn, unit.id)]);
    const days = range.dates.map((date) => {
      const r = rates.get(date);
      const price = r ? toMinor(r.price, conn.currency) : null;
      const min = r && Number.isInteger(r.minNights) && (r.minNights as number) > 1 ? { min_nights: r.minNights as number } : {};
      return !taken.has(date) && price !== null && price > 0 ? { date, available: true, price, ...min } : { date, available: false, ...min };
    });
    return json(200, { unit: String(unit.id), currency: conn.currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: the website's own total for the stay, signed. The Quote API prices the stay as the website does; its
   * total is signed as it is, and its parts are passed on only when they add up to it exactly.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const unit = await unitOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: String(unit.id), name: plain(unit.name, 120) } };
    const rules = unit.pets !== undefined ? { rules: { pets: unit.pets } } : {};
    const page = unit.page ? bookingPage(unit.page, stay) : null;
    const checkout = page ? ["partner_link"] : [];
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, ...rules, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > unit.sleeps) return unavailable("too_many_guests");

    const nights: string[] = [];
    for (let d = dayNumber(stay.check_in); d < dayNumber(stay.check_out); d++) nights.push(isoDay(d));
    const taken = await reservedOf(conn, unit.id);
    if (nights.some((n) => taken.has(n))) return unavailable("dates_unavailable");

    const q = await client(conn).quote(unit.id, stay.check_in, stay.check_out);
    if ("refused" in q) {
      if (q.refused === "breaks_rules") return unavailable(unit.minNights && nights.length < unit.minNights ? "below_minimum_stay" : "booking_rules");
      return json(200, { state: "unknown", reason: q.refused === "no_property" ? "The home cannot be quoted right now." : "The booking system did not accept these dates." });
    }
    // The answer must be for this home and these dates, in dollars, with an exact total: never guessed or rounded.
    if (Number(q.propertyId) !== unit.id || q.checkIn !== stay.check_in || q.checkOut !== stay.check_out)
      return json(200, { state: "unknown", reason: "The booking system answered for another stay." });
    if (q.currency !== conn.currency) return json(200, { state: "unknown", reason: "The booking system priced the stay in another currency." });
    const total = toMinor(q.total, conn.currency);
    if (total === null || total <= 0) return json(200, { state: "unknown", reason: "The booking system gave a total that cannot be passed on exactly." });

    // The parts on top of the rent: the discount, cleaning and each tax. Shown only when rent and parts make the total.
    const rent = toMinor(q.baseRent, conn.currency);
    const parts: { label: string; amount: number | null }[] = [];
    if (q.discount && q.discount.amount) {
      const off = toMinor(q.discount.amount, conn.currency);
      const kind = q.discount.type === "weekly" ? "Weekly discount" : q.discount.type === "monthly" ? "Monthly discount" : "Discount";
      parts.push({ label: kind, amount: off === null ? null : -Math.abs(off) });
    }
    if (q.cleaningFee) parts.push({ label: "Cleaning fee", amount: toMinor(q.cleaningFee, conn.currency) });
    for (const [k, v] of Object.entries(q.taxes)) if (k !== "total" && v) parts.push({ label: taxLabel(k), amount: toMinor(v, conn.currency) });
    if (q.roundingAdjustment) parts.push({ label: "Rounding", amount: toMinor(q.roundingAdjustment, conn.currency) });
    const exactParts = rent !== null && parts.every((p) => p.amount !== null) && rent + parts.reduce((s, p) => s + (p.amount as number), 0) === total;
    const adjustments = exactParts ? parts.map((p) => ({ label: p.label, amount: p.amount as number })) : [];

    // The guest gets a link on this adapter's host that forwards to the home's page: only this adapter can make one.
    const link = page ? kit.links.mint(conn, page, kit.now() + LINK_MS) : undefined;
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        ...rules,
        availability: { available: true },
        price: { currency: conn.currency, agent_total: total, minor_unit: true, exact: true, ...(adjustments.length ? { adjustments } : {}) },
        booking: { checkout, ...(link ? { direct_booking_url: link } : {}) },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: the guest books and pays on the website; the only answer is the link of the quote. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer } = kit.offers.read(conn, body.offer);
    const quoted = offer as { booking: { checkout: string[]; direct_booking_url?: string } };
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    if (body.method !== "partner_link") throw bad("method must be partner_link: guests book and pay on the host's website.");
    if (!quoted.booking.checkout.includes("partner_link") || !quoted.booking.direct_booking_url) throw bad("This quote has no booking link.");
    if (kit.offers.validUntil(offer) <= kit.now()) throw bad("The quote has expired; ask for a new one.");
    return json(200, { state: "redirect", url: quoted.booking.direct_booking_url });
  }

  const handle = createStayApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => {
      listings.delete(conn.id);
      checked.delete(conn.id);
    },
    status,
    units,
    calendar,
    quote,
    book,
  });
  return { handle, cfg, kit };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "direct-api", create: (env, deps) => createAdapter(env, deps) };
