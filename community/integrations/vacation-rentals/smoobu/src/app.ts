/**
 * The stay/1 adapter for Smoobu (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer, a booking in its id. The one thing remembered is that a quote already became a reservation, so that one
 * quote makes one.
 */
import {
  AdapterError,
  MAX_UNITS,
  bad,
  cap,
  createKit,
  createStayApp,
  dayNumber,
  fromMinor,
  getJson,
  isoDay,
  json,
  plain,
  priceable,
  publicHttps,
  setJson,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { RateLimited, Refused, SmoobuClient, type ApartmentDetail, type Credentials } from "./smoobu.ts";

/**
 * A connection: what the business gave when it connected, and what was learnt from Smoobu then. It is sealed inside
 * the connection token BizPlug holds and kept nowhere else.
 */
export type Connection = {
  /** The business's Smoobu API key and its secret (Settings > Advanced > API Keys). */
  apiKey: string;
  apiSecret: string;
  /** The Smoobu user the key belongs to: checkApartmentAvailability's `customerId`. */
  customerId: number;
  /** The one currency this connection's apartments are priced in. */
  currency: string;
  /** The business's own booking page. Unset: no booking link is offered. */
  bookingUrl?: string;
  /** Only these apartments. Unset: every apartment of the account, the first 50 that can be offered. */
  apartments?: number[];
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** That a quote became a reservation is remembered this long: far past the quote's own ten minutes. */
const MADE_MS = 24 * 3600_000;
/** After a reservation Smoobu may or may not have made, the same quote may be tried again after this long. */
const RETRY_MS = 2 * 60_000;
/** The apartments are read again once they are this old (one call for the list, one for each apartment). */
const LISTING_MS = 5 * 60_000;
/** The key is asked about again for /v1/status once this long has passed. */
const STATUS_MS = 60_000;
const MAX_REMEMBERED = 2_000;
/** Apartment details read at the same moment: Smoobu allows 700 calls a minute for a user. */
const PARALLEL = 10;
/** At most this many apartment ids at connect. */
const MAX_NAMED = 50;

/**
 * Smoobu's own reasons for a stay it will not take (docs: "Check Availability", errors). Any other answer without
 * the apartment says nothing certain.
 */
const REASONS: Record<number, string> = {
  400: "too_many_guests",
  401: "below_minimum_stay",
  402: "closed_to_arrival",
  403: "below_minimum_lead_time",
  404: "below_minimum_gap_between_bookings",
};

/** One apartment as stay/1 can offer it. */
export type Unit = { id: number; name: string; maxGuests: number; bedrooms?: number; currency: string };
/** What reading an account found: the apartments that can be offered, and those left out with a reason. */
type Listing = { units: Unit[]; leftOut: { id: number; why: "currency" | "guests" }[]; missing: number[] };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (creds: Credentials) => new SmoobuClient({ api: cfg.api, fetch: kit.fetch, now: kit.now }, { apiKey: creds.apiKey, apiSecret: creds.apiSecret });

  // ---------- what Smoobu says about an account ----------

  /**
   * The apartments an account can offer, in Smoobu's order: the named ones, or every one. Each is read once more for
   * how many it sleeps and its currency, at most 50, ten at a time.
   */
  async function readListing(creds: Credentials, only: number[] | undefined, currency: string | undefined): Promise<Listing> {
    const api = client(creds);
    const all = await api.apartments();
    const chosen = only ? all.filter((a) => only.includes(a.id)) : all;
    const missing = only ? only.filter((id) => !all.some((a) => a.id === id)) : [];
    const picked = chosen.filter((a) => plain(a.name, 120)).slice(0, MAX_UNITS);
    const details: ApartmentDetail[] = [];
    for (let i = 0; i < picked.length; i += PARALLEL) details.push(...(await Promise.all(picked.slice(i, i + PARALLEL).map((a) => api.apartment(a.id)))));
    const units: Unit[] = [];
    const leftOut: Listing["leftOut"] = [];
    picked.forEach((a, i) => {
      const d = details[i];
      // A unit must say how many guests it takes, and its prices must be passed on exactly.
      if (!d.maxOccupancy || d.maxOccupancy < 1) return leftOut.push({ id: a.id, why: "guests" });
      if (!priceable(d.currency) || (currency && d.currency !== currency)) return leftOut.push({ id: a.id, why: "currency" });
      units.push({ id: a.id, name: plain(a.name, 120), maxGuests: d.maxOccupancy, ...(Number.isInteger(d.bedrooms) && d.bedrooms! >= 0 ? { bedrooms: d.bedrooms } : {}), currency: d.currency! });
    });
    return { units, leftOut, missing };
  }

  /**
   * Read every five minutes for each connection, in this process's memory only. BizPlug asks for up to 20 calendars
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
  function listingOf(conn: Connected): Promise<Listing> {
    const hit = listings.get(conn.id);
    return hit && kit.now() - hit.at < LISTING_MS ? hit.value : keep(conn.id, readListing(conn, conn.apartments, conn.currency));
  }
  async function unitOf(conn: Connected, unit: string) {
    const found = /^\d{1,15}$/.test(unit) ? (await listingOf(conn)).units.find((u) => String(u.id) === unit) : undefined;
    if (!found) throw new AdapterError("not_found", "No such unit on this connection.");
    return found;
  }
  /** When the key was last seen to work, for each connection: /v1/status asks Smoobu again after a minute. */
  const checked = new Map<string, number>();

  const labelOf = (l: Listing, currency: string) => {
    const n = l.units.length;
    const out = l.leftOut.length ? `, ${l.leftOut.length} left out` : "";
    return cap(`Smoobu: ${n} apartment${n === 1 ? "" : "s"} in ${currency}${out}`, 120);
  };
  /** How a stay can be booked: Smoobu holds nothing that ends by itself, so there is no bizplug_checkout (README). */
  const methods = (conn: Connected) => [...(conn.bookingUrl ? ["partner_link"] : []), "host_confirms"];

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the API key and secret, checked with Smoobu before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const apiKey = text("api_key");
    const apiSecret = text("api_secret");
    // Printable characters only: the key goes into a header, the secret into the signature.
    if (!apiKey || apiKey.length > 256 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Smoobu API key is required.");
    if (!apiSecret || apiSecret.length > 256 || /[^\x21-\x7e]/.test(apiSecret))
      throw bad("The API secret of that key is required: Smoobu signs every call with it (Settings > Advanced > API Keys, Generate Secret).");
    let bookingUrl: string | undefined;
    if (text("booking_url")) {
      const page = publicHttps(text("booking_url"), 500);
      if (!page) throw bad("booking_url must be an https address, without a port, a user name or a password.");
      bookingUrl = page.toString();
    }
    let apartments: number[] | undefined;
    if (text("apartment_ids")) {
      const parts = text("apartment_ids").split(/[\s,]+/).filter(Boolean);
      if (parts.length > MAX_NAMED || parts.some((p) => !/^\d{1,15}$/.test(p))) throw bad(`apartment_ids must be Smoobu apartment ids (numbers), at most ${MAX_NAMED}, separated by commas.`);
      apartments = [...new Set(parts.map(Number))];
    }

    const creds = { apiKey, apiSecret };
    let me: { id: number };
    let found: Listing;
    try {
      me = await client(creds).me();
      found = await readListing(creds, apartments, undefined);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Smoobu does not accept this API key and secret.");
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (found.missing.length) throw bad(`This Smoobu account has no apartment ${found.missing.join(", ")}.`);
    if (apartments) {
      const unusable = found.leftOut.map((l) => `${l.id} (${l.why === "guests" ? "no maximum occupancy" : "a currency that cannot be passed on safely"})`);
      if (unusable.length) throw bad(`These apartments cannot be offered: ${unusable.join(", ")}.`);
    }
    const currencies = [...new Set(found.units.map((u) => u.currency))];
    if (!found.units.length) throw bad("This Smoobu account has no apartment to offer: each needs a maximum occupancy and a currency whose amounts can be passed on exactly.");
    if (currencies.length > 1) throw bad(`These apartments are priced in ${currencies.join(" and ")}. A connection has one currency: give the apartment ids of one.`);
    const currency = currencies[0];
    const conn: Connected = { id: kit.tokens.newId(), apiKey, apiSecret, customerId: me.id, currency, ...(bookingUrl ? { bookingUrl } : {}), ...(apartments ? { apartments } : {}) };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve(found));
    checked.set(conn.id, kit.now());
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found, currency) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Smoobu (at most once a minute), so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    if (kit.now() - (checked.get(conn.id) ?? 0) >= STATUS_MS) {
      await client(conn).me();
      if (checked.size >= MAX_REMEMBERED) checked.delete(checked.keys().next().value!);
      checked.set(conn.id, kit.now());
    }
    const found = await listingOf(conn);
    return json(200, { ok: found.units.length > 0, label: labelOf(found, conn.currency), units: found.units.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names are plain text. */
  async function units(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, {
      units: found.units.map((u) => ({ id: String(u.id), name: u.name, max_guests: u.maxGuests, ...(u.bedrooms !== undefined ? { bedrooms: u.bedrooms } : {}) })),
    });
  }

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only when Smoobu says so, with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const unit = await unitOf(conn, range.unit);
    const rates = await client(conn).rates(unit.id, range.from, range.to);
    const days = range.dates.map((date) => {
      const d = rates.get(date);
      // A day Smoobu left out, or priced in a way that cannot be passed on exactly, is not open.
      const price = d && d.available === 1 ? toMinor(d.price, unit.currency) : null;
      const min = d && Number.isInteger(d.min_length_of_stay) && (d.min_length_of_stay as number) > 1 ? { min_nights: d.min_length_of_stay as number } : {};
      return price !== null && price > 0 ? { date, available: true, price, ...min } : { date, available: false, ...min };
    });
    return json(200, { unit: String(unit.id), currency: unit.currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: Smoobu's own price for the stay, signed. Smoobu's checkApartmentAvailability answers one price for
   * the apartment and the dates; it is signed as it is, never added up here.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const unit = await unitOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: String(unit.id), name: unit.name } };
    const checkout = methods(conn);
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > unit.maxGuests) return unavailable("too_many_guests");
    const api = client(conn);
    const a = await api.availability(unit.id, { arrival: stay.check_in, departure: stay.check_out, guests: stay.adults + stay.children, customerId: conn.customerId });
    if (!a.available) {
      if (a.errorCode !== undefined && REASONS[a.errorCode]) return unavailable(REASONS[a.errorCode]);
      // Without a reason of Smoobu's, the stay is signed unavailable only when a night of it is certainly taken.
      const rates = await api.rates(unit.id, stay.check_in, stay.check_out);
      const nights: string[] = [];
      for (let d = dayNumber(stay.check_in); d < dayNumber(stay.check_out); d++) nights.push(isoDay(d));
      if (nights.some((d) => rates.get(d)?.available === 0)) return unavailable("dates_unavailable");
      return json(200, { state: "unknown", reason: "Smoobu did not say why the stay cannot be booked." });
    }
    if (a.currency !== unit.currency) return json(200, { state: "unknown", reason: "Smoobu priced the stay in another currency." });
    // The total, exact, or no quote at all: an amount is never rounded or guessed.
    const total = toMinor(a.price, unit.currency);
    if (total === null || total <= 0) return json(200, { state: "unknown", reason: "Smoobu gave a price that cannot be passed on exactly." });

    let link: string | undefined;
    if (conn.bookingUrl) {
      // The business's own page, with the stay in its address. The guest gets a link on this adapter's host that
      // forwards there: only this adapter can make one, and it ends with the connection.
      const page = new URL(conn.bookingUrl);
      const values: Record<string, string> = { apartment_id: String(unit.id), check_in: stay.check_in, check_out: stay.check_out, adults: String(stay.adults), children: String(stay.children), guests: String(stay.adults + stay.children) };
      let target = page.toString();
      const placeholders = /\{(apartment_id|check_in|check_out|adults|children|guests)\}/g;
      if (placeholders.test(decodeURI(target))) target = decodeURI(target).replace(placeholders, (_, k: string) => encodeURIComponent(values[k]));
      const safe = publicHttps(target, 1000);
      if (safe) link = kit.links.mint(conn, safe.toString(), kit.now() + LINK_MS);
    }
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency: unit.currency, agent_total: total, minor_unit: true, exact: true },
        booking: { checkout, ...(link ? { direct_booking_url: link } : {}) },
      }),
    });
  }

  // ---------- booking ----------

  /** A guest's name as Smoobu's two fields: the last word is the last name. */
  const namesOf = (name: string) => {
    const words = name.trim().split(/\s+/);
    const last = words.pop()!;
    return words.length ? { firstName: words.join(" "), lastName: last } : { lastName: last };
  };

  /**
   * stay/1 §7.1: a booking link, or a request the host answers. Smoobu has no request or hold of its own, so a
   * request is a reservation in Smoobu marked as not paid, with a notice that says so: it blocks the nights at once,
   * and the host keeps it (accepts) or cancels it (declines) in Smoobu.
   */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, key } = kit.offers.read(conn, body.offer);
    const quoted = offer as { price: { agent_total: number; currency: string }; booking: { checkout: string[]; direct_booking_url?: string } };
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    const method = body.method;
    if (method !== "partner_link" && method !== "host_confirms") throw bad("method must be partner_link or host_confirms.");
    if (!quoted.booking.checkout.includes(method)) throw bad("This quote does not allow that method.");
    const expired = kit.offers.validUntil(offer) <= kit.now();
    if (method === "partner_link") {
      if (expired || !quoted.booking.direct_booking_url) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: quoted.booking.direct_booking_url });
    }
    const guest = kit.read.guest(body);
    const unit = await unitOf(conn, stay.unit);

    // One quote makes one reservation, however often the call is repeated and on whichever instance. A repeat
    // answers what the first call answered. `add` is true for exactly one caller, and the claim outlives the quote.
    const made = `made:${key}`;
    const answered = async () => {
      const before = await getJson<{ method: string; answer: Record<string, unknown> }>(kit.store, made);
      return before ? json(200, before.answer) : null;
    };
    const earlier = await answered();
    if (earlier) return earlier;
    if (expired) throw bad("The quote has expired; ask for a new one.");
    if (!(await kit.store.add(made, "", MADE_MS))) {
      const meanwhile = await answered();
      if (meanwhile) return meanwhile;
      throw new AdapterError("upstream_unavailable", "This booking is being made; try again shortly.", 5);
    }

    const api = client(conn);
    let reservationId: string;
    try {
      // Smoobu does not document that it refuses a reservation over taken nights, so they are asked about first.
      const a = await api.availability(unit.id, { arrival: stay.check_in, departure: stay.check_out, guests: stay.adults + stay.children, customerId: conn.customerId });
      if (!a.available) {
        await kit.store.delete(made).catch(() => undefined);
        throw new AdapterError("unavailable", "The stay was taken since the quote.");
      }
      const total = `${fromMinor(quoted.price.agent_total, quoted.price.currency)} ${quoted.price.currency}`;
      reservationId = await api.reserve({
        arrivalDate: stay.check_in,
        departureDate: stay.check_out,
        apartmentId: unit.id,
        ...namesOf(guest.name),
        email: guest.email,
        ...(guest.phone ? { phone: guest.phone } : {}),
        adults: stay.adults,
        children: stay.children,
        price: fromMinor(quoted.price.agent_total, quoted.price.currency),
        priceStatus: 0,
        notice: `Booking request from the BizPlug plug-in. Quoted ${total}, not paid. Keep this booking to accept the request, or cancel it to decline.`,
      });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unavailable") throw e;
      // Smoobu said no (a refusal, the key, the rate limit): certainly nothing was made, and the claim is given
      // back. After anything else (no answer in time, a 5xx, an answer that cannot be read) a reservation may
      // exist: the claim is kept for two minutes, so a retry cannot book twice, then the quote may be tried again.
      const nothingMade = e instanceof Refused || e instanceof RateLimited || (e instanceof AdapterError && e.code === "unauthorized");
      await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS)).catch(() => undefined);
      throw e;
    }
    // The booking id: Smoobu's own id and the signed total, tagged for this connection.
    const id = kit.refs.mint(conn, method, [reservationId, quoted.price.agent_total, quoted.price.currency]);
    const answer = { state: "requested", id };
    // If this write fails the claim stays as it is: the reservation exists, and nothing books the quote again.
    await setJson(kit.store, made, { method, answer }, MADE_MS).catch(() => console.error(`${cfg.name}: a reservation was made but could not be recorded`));
    return json(200, answer);
  }

  /** stay/1 §7.2, GET: a request stands until the host cancels it in Smoobu, which declines it. */
  async function bookingState(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "host_confirms", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    let r;
    try {
      r = await client(conn).reservation(parts[0]);
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) throw new AdapterError("not_found", "No such booking on this connection.");
      throw e;
    }
    return json(200, { state: r.type === "cancellation" ? "declined" : "requested", id });
  }

  /** A request in Smoobu is not a hold: there is nothing to confirm or release. */
  const notAHold = async () => {
    throw bad("This is a booking request in Smoobu, not a hold: there is nothing to confirm or release here. The host keeps or cancels it in Smoobu.");
  };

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
    bookingState,
    confirm: notAHold,
    release: notAHold,
  });
  return { handle, cfg, kit };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "smoobu", create: (env, deps) => createAdapter(env, deps) };
