/**
 * The stay/1 adapter for Channex (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token and a quote in its
 * signed offer. Channex is a channel manager: it holds a rate, the rooms left and the restrictions for each rate plan
 * and night, and has no call that prices a stay. So a total is signed only where the business said its nightly rates
 * in Channex are the whole price, and only when Channex shows nothing that would be added to them (README: The
 * total). Guests book on the business's own page, through a link only this adapter can make: the adapter makes no
 * booking in Channex (README: Not built, and why).
 */
import {
  AdapterError,
  MAX_UNITS,
  UNIT_ID,
  bad,
  cap,
  createKit,
  createStayApp,
  dayNumber,
  isoDay,
  json,
  plain,
  priceable,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { ChannexClient, Refused, type Night, type Nights, type Property, type RatePlan, type RoomType } from "./channex.ts";
import { loadConfig } from "./config.ts";

/**
 * A connection: what the business gave when it connected, sealed inside the connection token BizPlug holds and
 * kept nowhere else. Kept small: a token is at most 2,048 characters.
 */
export type Connection = {
  /** The Channex API key. */
  apiKey: string;
  /** The Channex property this connection offers. */
  propertyId: string;
  /** Only these rate plans, one for each room type; empty lets the adapter choose (README: Which rate plan). */
  ratePlanIds: string[];
  /** Where a guest books: the business's own page, with placeholders. Empty when it gave none. */
  bookingUrl: string;
  /** The business said its nightly rates in Channex are the whole price of a stay: their sum may be signed. */
  totals: boolean;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number } };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The property, its room types and its rate plans are read again once they are this old; a tax set too. */
const LISTING_MS = 60_000;
/** BizPlug's calendars for one business, asked at the same moment for the same days, share one reading. */
const NIGHTS_MS = 10_000;
const MAX_REMEMBERED = 2_000;
const RATE_PLAN_IDS = 25;

/** A room type with the one rate plan it is offered at. */
type Offered = { room: RoomType; plan: RatePlan };
type Listing = { property: Property; offered: Offered[]; plans: RatePlan[]; rooms: RoomType[] };

const PLACEHOLDER = /\{(unit|room_type_id|rate_plan_id|check_in|check_out|adults|children|guests)\}/g;
type LinkStay = { unit: string; rate_plan_id: string; check_in: string; check_out: string; adults: number; children: number };

/** The booking page for one stay: its placeholders filled in. A page without placeholders is used as it is. */
export function bookingPage(template: string, s: LinkStay) {
  const values: Record<string, string> = { unit: s.unit, room_type_id: s.unit, rate_plan_id: s.rate_plan_id, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
  return template.replace(PLACEHOLDER, (_, k: string) => encodeURIComponent(values[k]));
}

/** The host of a booking page, or null when it is not https or its host is not written out. */
export function bookingHost(template: string): string | null {
  const t = template.trim();
  // A backslash or a control character is read differently by different software: refused anywhere in the address.
  if (/[\\\u0000- \u007f]/.test(t)) return null;
  const m = /^https:\/\/([^/?#]+)/i.exec(t);
  if (!m || /[{}@:%]/.test(m[1])) return null;
  try {
    const u = new URL(`https://${m[1]}/`);
    return u.hostname && u.hostname.includes(".") ? u.hostname : null;
  } catch {
    return null;
  }
}

/** The page a guest is sent to for one stay, or undefined when the filled-in address would leave its saved host. */
function linkTarget(template: string, s: LinkStay): string | undefined {
  const saved = bookingHost(template);
  if (!saved) return undefined;
  try {
    const target = new URL(bookingPage(template, s));
    return target.protocol === "https:" && !target.username && !target.password && !target.port && target.hostname === saved ? target.toString() : undefined;
  } catch {
    return undefined;
  }
}
const SAMPLE: LinkStay = { unit: "1", rate_plan_id: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 };

const positiveInt = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);
/** A room type stay/1 can offer: an id it allows, a name, a whole room (not a bed in a dorm) for at least one adult. */
const offerable = (r: RoomType) => UNIT_ID.test(r.id) && Boolean(plain(r.title, 120)) && r.kind !== "dorm" && r.adults >= 1;
/** A rate plan this adapter can read a price from: the property's own, one price whatever the number of guests. */
const readable = (p: RatePlan) => p.sellMode === "per_room" && !p.byChannel;

/**
 * The room types to offer, each with one rate plan. With rate plans named: those, in the order given, one for each
 * room type. Without: a room type is offered when exactly one of its rate plans is readable, or exactly one of
 * them does not follow another rate plan. A room type where neither holds is left out rather than guessed at.
 */
export function choose(rooms: RoomType[], plans: RatePlan[], named: string[]): Offered[] {
  const out: Offered[] = [];
  if (named.length) {
    for (const id of named) {
      const plan = plans.find((p) => p.id === id);
      const room = plan && rooms.find((r) => r.id === plan.roomTypeId);
      if (plan && room && readable(plan) && offerable(room) && !out.some((o) => o.room.id === room.id)) out.push({ room, plan });
    }
  } else {
    for (const room of rooms.filter(offerable)) {
      const own = plans.filter((p) => p.roomTypeId === room.id && readable(p));
      const base = own.filter((p) => !p.derived);
      const plan = own.length === 1 ? own[0] : base.length === 1 ? base[0] : undefined;
      if (plan) out.push({ room, plan });
    }
  }
  return out.slice(0, MAX_UNITS);
}

/** The one currency the offered rate plans are priced in, or null when they are priced in several. */
const currencyOfOffered = (offered: Offered[]) => (offered.length && offered.every((o) => o.plan.currency === offered[0].plan.currency) ? offered[0].plan.currency : null);

/** A night as a guest can have it: closed, or open at a price (null when the rate cannot be passed on exactly). */
function nightOf(n: Night | undefined, currency: string): { open: false } | { open: true; price: number | null } {
  if (!n || !n.complete || n.stopSell || !Number.isInteger(n.availability) || (n.availability as number) < 1) return { open: false };
  const p = toMinor(n.rate, currency);
  // A rate of 0 closes a night in Channex (Read Restrictions API: stop_sell).
  if (p === 0) return { open: false };
  return { open: true, price: p !== null && p > 0 ? p : null };
}

export function createChannex(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (apiKey: string) => new ChannexClient({ api: cfg.api, fetch: kit.fetch }, apiKey);

  /** The property, its room types and its rate plans, read at the same moment, and what is offered of them. */
  async function readListing(conn: Pick<Connection, "apiKey" | "propertyId" | "ratePlanIds">): Promise<Listing> {
    const c = client(conn.apiKey);
    const [property, rooms, plans] = await Promise.all([c.property(conn.propertyId), c.roomTypes(conn.propertyId), c.ratePlans(conn.propertyId)]);
    return { property, rooms, plans, offered: choose(rooms, plans, conn.ratePlanIds) };
  }

  /** What was read a moment ago, in this process's memory, so that calls made at the same moment share one reading. */
  type Kept<T> = Map<string, { at: number; value: Promise<T> }>;
  function keep<T>(map: Kept<T>, key: string, value: Promise<T>) {
    map.delete(key);
    if (map.size >= MAX_REMEMBERED) map.delete(map.keys().next().value!);
    map.set(key, { at: kit.now(), value });
    value.catch(() => map.get(key)?.value === value && map.delete(key));
    return value;
  }
  function kept<T>(map: Kept<T>, key: string, ms: number, read: () => Promise<T>): Promise<T> {
    const hit = map.get(key);
    return hit && kit.now() - hit.at < ms ? hit.value : keep(map, key, read());
  }
  const forget = (map: Kept<unknown>, id: string) => {
    for (const key of [...map.keys()]) if (key === id || key.startsWith(`${id} `)) map.delete(key);
  };

  const listings: Kept<Listing> = new Map();
  const calendars: Kept<Nights> = new Map();
  const taxSets: Kept<boolean> = new Map();
  const listingOf = (conn: Connected) => kept(listings, conn.id, LISTING_MS, () => readListing(conn));

  async function offeredOf(conn: Connected, unit: string) {
    const listing = await listingOf(conn);
    const offered = listing.offered.find((o) => o.room.id === unit);
    if (!offered) throw new AdapterError("not_found", "No such unit on this connection.");
    // Rate plans that changed in Channex since the connection was made are not passed on in two currencies.
    const currency = currencyOfOffered(listing.offered);
    if (!currency || !priceable(currency)) throw new AdapterError("upstream_unavailable", "This property's rate plans are priced in a currency that cannot be passed on safely.");
    return { ...offered, currency };
  }

  const labelOf = (l: Listing) => cap(`Channex: ${plain(l.property.title, 60) || "property"} (${l.offered.length} room type${l.offered.length === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the API key, checked with Channex before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Channex API key is required.");
    const askedProperty = typeof f.property_id === "string" ? f.property_id.trim() : "";
    if (askedProperty && !/^[A-Za-z0-9-]{1,40}$/.test(askedProperty)) throw bad("property_id must be a Channex property ID.");
    const ratePlanIds = typeof f.rate_plan_ids === "string" ? [...new Set(f.rate_plan_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (ratePlanIds.length > RATE_PLAN_IDS || ratePlanIds.some((x) => !UNIT_ID.test(x))) throw bad(`rate_plan_ids must be up to ${RATE_PLAN_IDS} Channex rate plan IDs, separated by commas.`);
    const asked = typeof f.totals === "string" ? f.totals.trim() : "";
    if (asked && asked !== "none" && asked !== "nightly_rates") throw bad("totals must be none or nightly_rates.");
    const totals = asked === "nightly_rates";
    let bookingUrl = "";
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      bookingUrl = f.booking_url.trim();
      if (bookingUrl.length > 1000 || !bookingHost(bookingUrl)) throw bad("booking_url must be an https address whose host is written out, without placeholders.");
      if (!linkTarget(bookingUrl, SAMPLE)) throw bad("booking_url must be an https address without a port, a user name or a password.");
    }
    // A quote with a total needs a page where the guest books it: Channex gives none.
    if (totals && !bookingUrl) throw bad("To quote totals (totals: nightly_rates), give your booking page (booking_url).");

    const c = client(apiKey);
    let propertyId: string;
    let found: Listing;
    try {
      if (askedProperty) {
        propertyId = askedProperty;
      } else {
        const all = await c.properties();
        if (all.length === 1) propertyId = all[0].id;
        else if (!all.length) throw bad("This API key opens no Channex property.");
        else throw bad(`This API key opens ${all.length === 100 ? "100 or more" : all.length} properties: give the property ID of the one to offer (${all.slice(0, 3).map((p) => p.id).join(", ")}${all.length > 3 ? ", ..." : ""}).`);
      }
      found = await readListing({ apiKey, propertyId, ratePlanIds });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Channex does not take this API key.");
      // A 4xx: most often a property the key was not given, or a property ID that is not one.
      if (e instanceof Refused) throw bad("Channex refused to read this property with this key. Check the property ID, and that the key has access to the property.");
      throw e;
    }
    // A connection that could never answer is refused now, with the reason, rather than left to fail in a chat.
    for (const id of ratePlanIds) {
      const plan = found.plans.find((p) => p.id === id);
      const room = plan && found.rooms.find((r) => r.id === plan.roomTypeId);
      if (!plan || !room) throw bad(`Channex has no rate plan ${id} in this property.`);
      if (plan.byChannel) throw bad(`Rate plan ${id} was made by a channel for its own mapping: name one of the property's own.`);
      if (plan.sellMode !== "per_room") throw bad(`Rate plan ${id} is sold per person. This adapter reads rate plans sold per room only.`);
      if (!offerable(room)) throw bad(`The room type of rate plan ${id} cannot be offered: it is a dorm, or it has no name or no adult bed space.`);
      if (ratePlanIds.some((other) => other !== id && found.plans.find((p) => p.id === other)?.roomTypeId === room.id)) throw bad(`Two of the rate plans named sell the same room type (${id}): name one rate plan for each room type.`);
    }
    if (!found.offered.length) throw bad("No room type of this property has exactly one rate plan of its own that is sold per room: give the rate plan to offer for each room type (rate_plan_ids).");
    const currency = currencyOfOffered(found.offered);
    if (!currency) throw bad("The rate plans offered are priced in more than one currency: give rate plans in one currency (rate_plan_ids).");
    if (!priceable(currency)) throw bad(`These rate plans are priced in ${plain(currency, 10) || "no currency"}, which cannot be passed on safely.`);
    const conn: Connected = { id: kit.tokens.newId(), apiKey, propertyId, ratePlanIds, bookingUrl, totals };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(listings, conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Channex, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, { ok: found.offered.length > 0, label: labelOf(found), units: found.offered.length, billing: { state: "free" } });
  }

  /** stay/1 §4: one unit for each room type offered. Names and descriptions are plain text. */
  async function units(conn: Connected) {
    const { offered } = await listingOf(conn);
    return json(200, {
      units: offered.map(({ room }) => ({
        id: room.id,
        name: plain(room.title, 120),
        max_guests: room.adults + room.children,
        ...(plain(room.description, 1000) ? { description: plain(room.description, 1000) } : {}),
        ...(room.photos.length ? { photos: room.photos.slice(0, 10) } : {}),
      })),
    });
  }

  /** stay/1 §5: one entry for every day asked about, from the room type's rate plan. A day is open only with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const { room, plan, currency } = await offeredOf(conn, range.unit);
    // One call answers for every rate plan of the property: BizPlug's calendars for the same days share it.
    const all = await kept(calendars, `${conn.id} ${range.from} ${range.to}`, NIGHTS_MS, () => client(conn.apiKey).restrictions(conn.propertyId, range.from, range.to));
    const nights = all.get(plan.id);
    const days = range.dates.map((date) => {
      const n = nights?.get(date);
      const night = nightOf(n, currency);
      const min = Math.max(positiveInt(n?.minStayArrival) ?? 1, positiveInt(n?.minStayThrough) ?? 1);
      const extra = {
        ...(min > 1 ? { min_nights: min } : {}),
        ...(n?.closedToArrival ? { closed_to_arrival: true } : {}),
        ...(n?.closedToDeparture ? { closed_to_departure: true } : {}),
      };
      return night.open && night.price !== null ? { date, available: true, price: night.price, ...extra } : { date, available: false, ...extra };
    });
    return json(200, { unit: room.id, currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: whether one stay can be had, signed; and its price only where the business said its nightly rates are
   * the whole price (`totals`). The total is then the sum of Channex's own rates for the nights, and it is signed
   * only when Channex shows nothing that would come on top: no tax or fee outside the rate, no fee for a child.
   * Nothing is rounded, and no tax is worked out here.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { room, plan, currency } = await offeredOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: room.id, name: plain(room.title, 120) } };
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout: ["partner_link"] } }) });
    const unknown = (reason: string) => json(200, { state: "unknown", reason });
    if (stay.adults > room.adults || stay.adults + stay.children > room.adults + room.children) return unavailable("too_many_guests");

    const api = client(conn.apiKey);
    // Asked at the same moment as the nights, and only for a total: whether the rate plan's taxes are in its rate.
    const taxSetId = conn.totals ? plan.taxSetId : null;
    const included = taxSetId ? kept(taxSets, `${conn.id} ${taxSetId}`, LISTING_MS, () => api.taxesIncluded(taxSetId)) : Promise.resolve(true);
    included.catch(() => undefined);
    // check_out included: its night is not stayed, but it says whether a guest may leave on that day.
    const nights = (await api.restrictions(conn.propertyId, stay.check_in, stay.check_out)).get(plan.id);
    if (!nights) return unknown("Channex gave no rates for this room type's rate plan.");
    const dates: string[] = [];
    for (let d = dayNumber(stay.check_in); d < dayNumber(stay.check_out); d++) dates.push(isoDay(d));
    const nightly = dates.map((date) => ({ date, night: nightOf(nights.get(date), currency) }));
    if (nightly.some((n) => !n.night.open)) return unavailable("dates_unavailable");
    const arrival = nights.get(stay.check_in)!;
    if (arrival.closedToArrival) return unavailable("closed_to_arrival");
    const departure = nights.get(stay.check_out);
    if (!departure || !departure.complete) return unknown("Channex did not say whether a guest may leave on that day.");
    if (departure.closedToDeparture) return unavailable("closed_to_departure");
    // The shortest stay: the arrival night's own minimum, and the minimum of every night stayed through.
    const min = Math.max(positiveInt(arrival.minStayArrival) ?? 1, ...dates.map((date) => positiveInt(nights.get(date)!.minStayThrough) ?? 1));
    const max = positiveInt(arrival.maxStay);
    if (dates.length < min) return unavailable("below_minimum_stay");
    if (max && dates.length > max) return unavailable("above_maximum_stay");

    if (!conn.totals) return unknown("Channex holds nightly rates, not the total of a stay, and this connection does not quote totals.");
    const prices = nightly.map((n) => (n.night.open ? n.night.price : null));
    if (prices.some((p) => p === null)) return unknown("Channex gave a rate that cannot be passed on exactly.");
    if (stay.children > 0 && toMinor(plan.childrenFee, currency) !== 0) return unknown("This rate plan has a fee for a child, which is not in Channex's nightly rate.");
    if (!(await included)) return unknown("This rate plan has a tax or a fee that comes on top of Channex's nightly rate.");
    const total = (prices as number[]).reduce((sum, p) => sum + p, 0);
    const target = linkTarget(conn.bookingUrl, { unit: room.id, rate_plan_id: plan.id, check_in: stay.check_in, check_out: stay.check_out, adults: stay.adults, children: stay.children });
    if (!target) return unknown("The booking page of this connection cannot be linked to.");
    const link = kit.links.mint(conn, target, kit.now() + LINK_MS);
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency, agent_total: total, minor_unit: true, exact: true, breakdown: nightly.map((n, i) => ({ date: n.date, nightly_rate: (prices as number[])[i] })) },
        booking: { checkout: ["partner_link"], direct_booking_url: link },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: partner_link only. The guest books and pays on the business's own page. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    if (body.method !== "partner_link") throw bad("This adapter books with partner_link only: the guest books on the business's own booking page.");
    const stay = kit.read.stay(body);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer } = kit.offers.read(conn, body.offer);
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    const link = (offer.booking as { direct_booking_url?: unknown } | undefined)?.direct_booking_url;
    if (kit.offers.validUntil(offer) <= kit.now() || typeof link !== "string") throw bad("The quote has expired; ask for a new one.");
    return json(200, { state: "redirect", url: link });
  }

  const handle = createStayApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => {
      forget(listings as Kept<unknown>, conn.id);
      forget(calendars as Kept<unknown>, conn.id);
      forget(taxSets as Kept<unknown>, conn.id);
    },
    status,
    units,
    calendar,
    quote,
    book,
    ...(deps.deadlines ? { deadlines: deps.deadlines } : {}),
  });
  return { handle, cfg, kit };
}

/** The adapter as a server runs it, alone or beside others (../../kit/src/server.ts). */
export const channex: AdapterModule = { id: "channex", create: (env, deps) => createChannex(env, deps) };
