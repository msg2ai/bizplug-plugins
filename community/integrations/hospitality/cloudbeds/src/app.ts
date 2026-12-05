/**
 * The stay/1 adapter for Cloudbeds (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token and a quote in its
 * signed offer. Guests book on a page of the business's own, or on its Cloudbeds booking engine, through a link
 * only this adapter can make: the adapter makes no reservation in Cloudbeds (README: Not built, and why).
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
  fromMinor,
  isoDay,
  json,
  minorDigits,
  plain,
  priceable,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { CloudbedsClient, Refused, type HotelDetails, type RateNight, type RoomType } from "./cloudbeds.ts";
import { loadConfig } from "./config.ts";

/**
 * A connection: what the business gave when it connected, sealed inside the connection token BizPlug holds and
 * kept nowhere else. Kept small: a token is at most 2,048 characters.
 */
export type Connection = {
  /** The property's Cloudbeds API key (cbat_...). */
  apiKey: string;
  /** The Cloudbeds property this connection offers. */
  propertyId: string;
  /** Only these room types; empty is every room type of the property (the first 50). */
  roomTypeIds: string[];
  /** Where a guest books: the business's own page with placeholders, or the property's Cloudbeds booking engine. */
  bookingUrl: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number } };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The property and its room types are read again once they are this old. */
const LISTING_MS = 60_000;
const MAX_REMEMBERED = 2_000;
const ROOM_TYPE_IDS = 50;

type Listing = { hotel: HotelDetails; rooms: RoomType[] };

const PLACEHOLDER = /\{(unit|room_type_id|check_in|check_out|adults|children|guests)\}/g;

/** The booking page for one stay: its placeholders filled in. A page without placeholders is used as it is. */
export function bookingPage(template: string, s: { unit: string; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = { unit: s.unit, room_type_id: s.unit, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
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
function linkTarget(template: string, s: { unit: string; check_in: string; check_out: string; adults: number; children: number }): string | undefined {
  const saved = bookingHost(template);
  if (!saved) return undefined;
  try {
    const target = new URL(bookingPage(template, s));
    return target.protocol === "https:" && !target.username && !target.password && !target.port && target.hostname === saved ? target.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** A night a guest can stay: a room free, not blocked, at a price that can be passed on exactly. */
const openPrice = (n: RateNight | undefined, currency: string): number | null => {
  if (!n || n.blocked || !Number.isInteger(n.roomsAvailable) || (n.roomsAvailable as number) < 1) return null;
  // An unconfigured night and a sold-out night priced 0 look the same (docs: getRatePlans): neither is open.
  const p = toMinor(n.totalRate, currency);
  return p !== null && p > 0 ? p : null;
};
const positiveInt = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);
const nextDay = (date: string) => isoDay(dayNumber(date) + 1);

export function createCloudbeds(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (apiKey: string) => new CloudbedsClient({ api: cfg.api, fetch: kit.fetch }, apiKey);

  /** The property and the room types stay/1 can offer: an id it allows, a name, how many guests; the first 50. */
  async function readListing(conn: Pick<Connection, "apiKey" | "propertyId" | "roomTypeIds">): Promise<Listing> {
    const c = client(conn.apiKey);
    const [hotel, all] = await Promise.all([c.details(conn.propertyId), c.roomTypes(conn.propertyId)]);
    const chosen = conn.roomTypeIds.length ? all.filter((r) => conn.roomTypeIds.includes(r.id)) : all;
    return { hotel, rooms: chosen.filter((r) => UNIT_ID.test(r.id) && plain(r.name, 120) && r.maxGuests >= 1).slice(0, MAX_UNITS) };
  }

  /** Read once a minute for each connection, in this process's memory: BizPlug's 20 calendars wait for one reading. */
  const listings = new Map<string, { at: number; value: Promise<Listing> }>();
  function keep(id: string, value: Promise<Listing>) {
    listings.delete(id);
    if (listings.size >= MAX_REMEMBERED) listings.delete(listings.keys().next().value!);
    listings.set(id, { at: kit.now(), value });
    value.catch(() => listings.get(id)?.value === value && listings.delete(id));
    return value;
  }
  function listingOf(conn: Connected): Promise<Listing> {
    const hit = listings.get(conn.id);
    return hit && kit.now() - hit.at < LISTING_MS ? hit.value : keep(conn.id, readListing(conn));
  }
  async function roomOf(conn: Connected, unit: string) {
    const listing = await listingOf(conn);
    const room = listing.rooms.find((r) => r.id === unit);
    if (!room) throw new AdapterError("not_found", "No such unit on this connection.");
    return { hotel: listing.hotel, room };
  }
  /** A currency that changed in Cloudbeds since the connection was made is not passed on. */
  function currencyOf(hotel: HotelDetails) {
    if (!priceable(hotel.currency)) throw new AdapterError("upstream_unavailable", "This property's currency cannot be passed on safely.");
    return hotel.currency;
  }

  const labelOf = (l: Listing) => cap(`Cloudbeds: ${plain(l.hotel.name, 60) || "property"} (${l.rooms.length} room type${l.rooms.length === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the API key, checked with Cloudbeds before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Cloudbeds API key is required.");
    const askedProperty = typeof f.property_id === "string" ? f.property_id.trim() : "";
    if (askedProperty && !/^[A-Za-z0-9_-]{1,40}$/.test(askedProperty)) throw bad("property_id must be a Cloudbeds property ID.");
    const roomTypeIds = typeof f.room_type_ids === "string" ? [...new Set(f.room_type_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (roomTypeIds.length > ROOM_TYPE_IDS || roomTypeIds.some((x) => !UNIT_ID.test(x))) throw bad(`room_type_ids must be up to ${ROOM_TYPE_IDS} Cloudbeds room type IDs, separated by commas.`);
    let ownPage: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      ownPage = f.booking_url.trim();
      if (ownPage.length > 1000 || !bookingHost(ownPage)) throw bad("booking_url must be an https address whose host is written out, without placeholders.");
      if (!linkTarget(ownPage, { unit: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 })) throw bad("booking_url must be an https address without a port, a user name or a password.");
    }

    const c = client(apiKey);
    let propertyId: string;
    let found: Listing;
    try {
      const hotels = await c.hotels();
      if (askedProperty) {
        if (!hotels.some((h) => h.propertyID === askedProperty)) throw bad("This API key does not open that Cloudbeds property.");
        propertyId = askedProperty;
      } else if (hotels.length === 1) {
        propertyId = hotels[0].propertyID;
      } else if (!hotels.length) {
        throw bad("This API key opens no Cloudbeds property.");
      } else {
        throw bad(`This API key opens ${hotels.length} properties: give the property ID of the one to offer (${hotels.slice(0, 5).map((h) => h.propertyID).join(", ")}${hotels.length > 5 ? ", ..." : ""}).`);
      }
      found = await readListing({ apiKey, propertyId, roomTypeIds });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Cloudbeds does not take this API key.");
      // success:false or a 4xx: most often a scope the key was not given.
      if (e instanceof Refused) throw bad("Cloudbeds refused to read this property with this key. Check that the key has the scopes read:hotel, read:room and read:rate.");
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(found.hotel.currency)) throw bad(`This property's prices are in ${plain(found.hotel.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    const missing = roomTypeIds.filter((x) => !found.rooms.some((r) => r.id === x));
    if (missing.length) throw bad(`Cloudbeds has no room type ${missing.slice(0, 5).join(", ")} with a name and a number of guests in this property.`);
    if (!found.rooms.length) throw bad("This Cloudbeds property has no room type with a name and a number of guests.");
    // Where guests book: the page the business gave, else the property's own Cloudbeds booking engine.
    const engine = found.hotel.bookingUrl && bookingHost(found.hotel.bookingUrl) && linkTarget(found.hotel.bookingUrl, { unit: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }) ? found.hotel.bookingUrl.trim() : undefined;
    const bookingUrl = ownPage ?? engine;
    if (!bookingUrl) throw bad("Cloudbeds gives no booking-engine page for this property: give your own booking page (booking_url).");
    const conn: Connected = { id: kit.tokens.newId(), apiKey, propertyId, roomTypeIds, bookingUrl };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Cloudbeds, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, { ok: found.rooms.length > 0, label: labelOf(found), units: found.rooms.length, billing: { state: "free" } });
  }

  /** stay/1 §4: one unit for each room type. Names and descriptions are plain text. */
  async function units(conn: Connected) {
    const { rooms } = await listingOf(conn);
    return json(200, {
      units: rooms.map((r) => ({
        id: r.id,
        name: plain(r.name, 120),
        max_guests: r.maxGuests,
        ...(plain(r.description, 1000) ? { description: plain(r.description, 1000) } : {}),
        ...(r.photos.length ? { photos: r.photos.slice(0, 10) } : {}),
      })),
    });
  }

  /** stay/1 §5: one entry for every day asked about, from the room type's base rate. A day is open only with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const { hotel, room } = await roomOf(conn, range.unit);
    const currency = currencyOf(hotel);
    // endDate one day further: whether Cloudbeds counts it in is not documented, and a day too many is left unused.
    const nights = new Map((await client(conn.apiKey).baseRate(conn.propertyId, room.id, range.from, nextDay(range.to))).map((n) => [n.date, n]));
    const days = range.dates.map((date) => {
      const n = nights.get(date);
      const price = openPrice(n, currency);
      const extra = {
        ...(n && positiveInt(n.minLos) && (n.minLos as number) > 1 ? { min_nights: n.minLos as number } : {}),
        ...(n?.closedToArrival ? { closed_to_arrival: true } : {}),
        ...(n?.closedToDeparture ? { closed_to_departure: true } : {}),
      };
      return price !== null ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
    });
    return json(200, { unit: room.id, currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: the binding price of one stay, signed. The rooms total is the sum of Cloudbeds' own nightly rates of
   * the room type's base rate for these guests; Cloudbeds' getRoomsFeesAndTaxes adds its fees and taxes to it and
   * answers the grand total, which is what is signed. Nothing is rounded or added up here beyond that sum.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { hotel, room } = await roomOf(conn, stay.unit);
    const currency = currencyOf(hotel);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: room.id, name: plain(room.name, 120) } };
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout: ["partner_link"] } }) });
    const unknown = (reason: string) => json(200, { state: "unknown", reason });
    if (stay.adults + stay.children > room.maxGuests) return unavailable("too_many_guests");

    const api = client(conn.apiKey);
    const rates = new Map((await api.baseRate(conn.propertyId, room.id, stay.check_in, nextDay(stay.check_out), { adults: stay.adults, children: stay.children })).map((n) => [n.date, n]));
    const dates: string[] = [];
    for (let d = dayNumber(stay.check_in); d < dayNumber(stay.check_out); d++) dates.push(isoDay(d));
    const nightly = dates.map((date) => ({ date, price: openPrice(rates.get(date), currency) }));
    if (nightly.some((n) => n.price === null)) return unavailable("dates_unavailable");
    const arrival = rates.get(stay.check_in)!;
    if (arrival.closedToArrival) return unavailable("closed_to_arrival");
    const departure = rates.get(stay.check_out);
    if (!departure) return unknown("Cloudbeds did not say whether a guest may leave on that day.");
    if (departure.closedToDeparture) return unavailable("closed_to_departure");
    const min = positiveInt(arrival.minLos);
    const max = positiveInt(arrival.maxLos);
    if (min && dates.length < min) return unavailable("below_minimum_stay");
    if (max && dates.length > max) return unavailable("above_maximum_stay");

    const roomsMinor = nightly.reduce((sum, n) => sum + (n.price as number), 0);
    const roomsTotal = fromMinor(roomsMinor, currency).toFixed(minorDigits(currency));
    const fees = await api.feesAndTaxes(conn.propertyId, stay, roomsTotal);
    const total = toMinor(fees.grandTotal, currency);
    if (total === null || total < roomsMinor) return unknown("Cloudbeds gave a total that cannot be passed on exactly.");
    // What the total is made of, only where it adds up exactly to Cloudbeds' own total.
    const breakdown = nightly.map((n) => ({ date: n.date, nightly_rate: n.price as number }));
    const lines = fees.lines.map((l) => ({ label: plain(l.label, 60), amount: toMinor(l.amount, currency) })).filter((l) => l.amount !== 0);
    const linesOk = lines.every((l) => l.label && l.amount !== null);
    const adjustments = lines as { label: string; amount: number }[];
    const parts =
      linesOk && roomsMinor + adjustments.reduce((s, a) => s + a.amount, 0) === total
        ? { breakdown, ...(adjustments.length ? { adjustments } : {}) }
        : roomsMinor === total
          ? { breakdown }
          : {};

    const target = linkTarget(conn.bookingUrl, stay);
    if (!target) return unknown("The booking page of this connection cannot be linked to.");
    const link = kit.links.mint(conn, target, kit.now() + LINK_MS);
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency, agent_total: total, minor_unit: true, exact: true, ...parts },
        ...(hotel.checkIn && hotel.checkOut ? { rules: { check_in_time: hotel.checkIn, check_out_time: hotel.checkOut } } : {}),
        booking: { checkout: ["partner_link"], direct_booking_url: link },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: partner_link only. The guest books and pays on the business's page or its Cloudbeds booking engine. */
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
    disconnected: (conn) => void listings.delete(conn.id),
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
export const cloudbeds: AdapterModule = { id: "cloudbeds", create: (env, deps) => createCloudbeds(env, deps) };
