/**
 * The stay/1 adapter for Mews (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token and a quote in its
 * signed offer. Guests book on the property's Mews Booking Engine (or a page of the business's own), through a link
 * only this adapter can make: the adapter makes no reservation in Mews (README: Not built, and why).
 */
import {
  AdapterError,
  MAX_UNITS,
  UNIT_ID,
  addDays,
  bad,
  cap,
  createKit,
  createStayApp,
  dayNumber,
  hhmm,
  isoDay,
  json,
  localParts,
  plain,
  priceable,
  toMinor,
  validZone,
  zonedToUtc,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { CONNECT_PACE, MewsClient, Refused, type AgeCategory, type Category, type Enterprise, type Pricing, type Rate, type Service } from "./pms.ts";

/**
 * A connection: what the business gave when it connected, sealed inside the connection token BizPlug holds and
 * kept nowhere else. Kept small: a token is at most 2,048 characters.
 */
export type Connection = {
  /** The property's Mews AccessToken (docs: Authentication): one token for one property (enterprise). */
  accessToken: string;
  /** The bookable service whose room types are offered. */
  serviceId: string;
  /** The public rate every price is read for. */
  rateId: string;
  /** Only these resource categories; empty is every category that is a place to stay (the first 50). */
  roomTypeIds: string[];
  /** Where a guest books: the property's Mews Booking Engine, or a page of the business's own with placeholders. */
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
const ROOM_TYPE_IDS = 30;
/** Pages of 100 rates read to find the property's default rate (Mews answers the newest first, the default is the oldest). */
const RATE_PAGES = 10;
/** Resource categories that are not a place to stay (docs: restrictions > Resource category type). */
const NOT_A_STAY = new Set(["Office", "MeetingRoom", "ParkingSpot", "Desk", "TeamArea", "Membership"]);
const MEWS_ID = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

type Listing = { hotel: Enterprise; service: Service; rooms: Category[]; adult: AgeCategory; child?: AgeCategory };

const PLACEHOLDER = /\{(unit|room_type_id|check_in|check_out|adults|children|guests)\}/;
const PLACEHOLDERS = new RegExp(PLACEHOLDER.source, "g");
type StayArgs = { unit: string; check_in: string; check_out: string; adults: number; children: number };

/**
 * The booking page for one stay. A page with placeholders has them filled in. The Mews Booking Engine Standalone
 * (https://app.mews.com/distributor/<configuration id>) takes the stay as deeplink parameters
 * (docs: Booking Engine guide > Standalone > Deeplinks): mewsStart, mewsEnd, mewsAdultCount, mewsChildCount.
 */
export function bookingPage(template: string, s: StayArgs): string {
  const values: Record<string, string> = { unit: s.unit, room_type_id: s.unit, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
  if (PLACEHOLDER.test(template)) return template.replace(PLACEHOLDERS, (_, k: string) => encodeURIComponent(values[k]));
  const u = new URL(template);
  if (u.hostname === "app.mews.com" && u.pathname.startsWith("/distributor/")) {
    u.searchParams.set("mewsStart", s.check_in);
    u.searchParams.set("mewsEnd", s.check_out);
    u.searchParams.set("mewsAdultCount", String(s.adults));
    if (s.children > 0) u.searchParams.set("mewsChildCount", String(s.children));
    return u.toString();
  }
  return template;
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
function linkTarget(template: string, s: StayArgs): string | undefined {
  const saved = bookingHost(template);
  if (!saved) return undefined;
  try {
    const target = new URL(bookingPage(template, s));
    return target.protocol === "https:" && !target.username && !target.password && !target.port && target.hostname === saved ? target.toString() : undefined;
  } catch {
    return undefined;
  }
}

const SAMPLE: StayArgs = { unit: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 };
/** A label from a Mews order item type: "CityTax" is "City tax". */
const labelOf = (type: string) => {
  const words = type.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
/** The instant a local day starts, as the UTC text Mews takes for a time unit (docs: Time units). */
const unitStart = (date: string, zone: string) => new Date(zonedToUtc(date, 0, zone)).toISOString();
/**
 * The nights of a stay at the rate's own prices, only when every night is priced and they add up to exactly what Mews
 * priced the stay at: a stay with an extra guest or a discount does not, and then no breakdown is given.
 */
function breakdownOf(p: Pricing | null, categoryId: string, currency: string, zone: string, stayMinor: number): { date: string; nightly_rate: number }[] | undefined {
  const prices = p?.currency === currency ? p.byCategory.get(categoryId) : undefined;
  if (!p || !prices) return undefined;
  const nights = p.starts.map((s, i) => ({ date: unitDate(s, zone), nightly_rate: prices[i] && prices[i]!.currency === currency ? toMinor(prices[i]!.gross, currency) : null }));
  const ok = nights.length > 0 && nights.every((n) => n.nightly_rate !== null && n.nightly_rate > 0);
  return ok && nights.reduce((sum, n) => sum + (n.nightly_rate as number), 0) === stayMinor ? (nights as { date: string; nightly_rate: number }[]) : undefined;
}
/** The local date a time unit that starts at `utc` is the night of. */
const unitDate = (utc: string, zone: string) => localParts(Date.parse(utc) + 6 * 3_600_000, zone).date;

export function createMews(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (accessToken: string) => new MewsClient({ api: cfg.api, fetch: kit.fetch, clientToken: cfg.clientToken, client: cfg.client }, accessToken);

  /** The room types stay/1 can offer: an id it allows, a name, how many guests; the first 50. */
  function roomsOf(all: Category[], roomTypeIds: string[]): Category[] {
    const stays = all.filter((c) => !NOT_A_STAY.has(c.type));
    const chosen = roomTypeIds.length ? stays.filter((c) => roomTypeIds.some((id) => id.toLowerCase() === c.id.toLowerCase())) : stays;
    return chosen.filter((c) => UNIT_ID.test(c.id) && plain(c.name, 120) && c.capacity + c.extraCapacity >= 1).slice(0, MAX_UNITS);
  }
  /** Adult, and the Child category with the highest age limit (the one that pays most). */
  function agesOf(all: AgeCategory[]) {
    const adult = all.find((a) => a.classification === "Adult");
    const child = all.filter((a) => a.classification === "Child").sort((a, b) => (b.maxAge ?? 17) - (a.maxAge ?? 17))[0];
    if (!adult) throw new AdapterError("upstream_unavailable", "This Mews service has no active Adult age category.");
    return { adult, ...(child ? { child } : {}) };
  }
  function build(hotel: Enterprise, services: Service[], serviceId: string, cats: Category[], ages: AgeCategory[], roomTypeIds: string[]): Listing {
    const service = services.find((s) => s.id.toLowerCase() === serviceId.toLowerCase());
    if (!service) throw new AdapterError("upstream_unavailable", "The Mews service of this connection is no longer a bookable service counted in days.");
    if (!validZone(hotel.timeZone)) throw new AdapterError("upstream_unavailable", "The property's time zone is not one this adapter knows.");
    return { hotel, service, rooms: roomsOf(cats, roomTypeIds), ...agesOf(ages) };
  }
  async function readListing(conn: Pick<Connection, "accessToken" | "serviceId" | "roomTypeIds">): Promise<Listing> {
    const c = client(conn.accessToken);
    const [hotel, services, cats, ages] = await Promise.all([c.enterprise(), c.services(), c.categories(conn.serviceId), c.ageCategories(conn.serviceId)]);
    return build(hotel, services, conn.serviceId, cats, ages, conn.roomTypeIds);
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
    return { listing, room };
  }
  /** A currency that changed in Mews since the connection was made is not passed on. */
  function currencyOf(hotel: Enterprise) {
    if (!priceable(hotel.currency)) throw new AdapterError("upstream_unavailable", "This property's currency cannot be passed on safely.");
    return hotel.currency;
  }

  const labelFor = (l: Listing) => cap(`Mews: ${plain(l.hotel.name, 60) || "property"} (${l.rooms.length} room type${l.rooms.length === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the property's access token, checked with Mews before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const accessToken = text("access_token");
    // Printable characters only: the token goes into a JSON body.
    if (!accessToken || accessToken.length > 200 || /[^\x21-\x7e]/.test(accessToken)) throw bad("A Mews access token is required.");
    const askedService = text("service_id");
    if (askedService && !MEWS_ID.test(askedService)) throw bad("service_id must be the ID of a Mews service.");
    const askedRate = text("rate_id");
    if (askedRate && !MEWS_ID.test(askedRate)) throw bad("rate_id must be the ID of a Mews rate.");
    const roomTypeIds = [...new Set(text("room_type_ids").split(/[\s,]+/).filter(Boolean))];
    if (roomTypeIds.length > ROOM_TYPE_IDS || roomTypeIds.some((x) => !MEWS_ID.test(x))) throw bad(`room_type_ids must be up to ${ROOM_TYPE_IDS} Mews resource category IDs, separated by commas.`);
    const bookingUrl = text("booking_url");
    if (!bookingUrl) throw bad("booking_url is required: the property's Mews Booking Engine link (https://app.mews.com/distributor/...) or a booking page of your own.");
    if (bookingUrl.length > 1000 || !bookingHost(bookingUrl)) throw bad("booking_url must be an https address whose host is written out.");
    if (!linkTarget(bookingUrl, SAMPLE)) throw bad("booking_url must be an https address without a port, a user name or a password.");

    const c = client(accessToken);
    let serviceId: string;
    let rate: Rate;
    let found: Listing;
    try {
      const [hotel, services] = await Promise.all([c.enterprise(CONNECT_PACE), c.services(CONNECT_PACE)]);
      if (hotel.isPortfolio) throw bad("This is a portfolio access token: give the access token of one property.");
      if (!priceable(hotel.currency)) throw bad(`This property's prices are in ${plain(hotel.currency, 10) || "no currency"}, which cannot be passed on safely.`);
      if (!services.length) throw bad("This Mews property has no active bookable service counted in days.");
      const chosen = askedService ? services.find((s) => s.id.toLowerCase() === askedService.toLowerCase()) : services.length === 1 ? services[0] : services.find((s) => s.id.toLowerCase() === hotel.defaultServiceId?.toLowerCase());
      if (!chosen) {
        if (askedService) throw bad("service_id is not an active bookable service of this property.");
        throw bad(`This property has ${services.length} bookable services: give the service_id of the one to offer (${services.slice(0, 5).map((s) => `${s.id}${s.name ? ` ${plain(s.name, 30)}` : ""}`).join(", ")}${services.length > 5 ? ", ..." : ""}).`);
      }
      serviceId = chosen.id;
      const [cats, ages, rates] = await Promise.all([
        c.categories(serviceId, CONNECT_PACE),
        c.ageCategories(serviceId, CONNECT_PACE),
        askedRate ? c.rate(serviceId, askedRate, CONNECT_PACE).then((r) => (r ? [r] : [])) : c.publicRates(serviceId, RATE_PAGES, CONNECT_PACE),
      ]);
      if (askedRate) {
        if (!rates.length) throw bad("rate_id is not a public, enabled rate of that service.");
        rate = rates[0];
      } else {
        const def = rates.find((r) => r.isDefault) ?? (rates.length === 1 ? rates[0] : undefined);
        if (!def) throw bad(`Mews names no default public rate for this service: give the rate_id to read prices for${rates.length ? ` (${rates.slice(0, 5).map((r) => `${r.id} ${plain(r.name, 30)}`).join(", ")}${rates.length > 5 ? ", ..." : ""})` : ""}.`);
        rate = def;
      }
      found = build(hotel, services, serviceId, cats, ages, roomTypeIds);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Mews does not take this access token.");
      // A 400 or 403: most often an integration that is not enabled for the property, or a permission it lacks.
      if (e instanceof Refused) throw bad("Mews refused to read this property with this access token. Check that the integration is enabled for the property in Mews.");
      throw e;
    }
    const missing = roomTypeIds.filter((x) => !found.rooms.some((r) => r.id.toLowerCase() === x.toLowerCase()));
    if (missing.length) throw bad(`Mews has no active resource category ${missing.slice(0, 3).join(", ")} with a name and a capacity in this service.`);
    if (!found.rooms.length) throw bad("This Mews service has no active resource category that is a place to stay.");
    const conn: Connected = { id: kit.tokens.newId(), accessToken, serviceId, rateId: rate.id, roomTypeIds, bookingUrl };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelFor(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Mews, so a token that stopped working shows here (401). */
  async function status(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, { ok: found.rooms.length > 0, label: labelFor(found), units: found.rooms.length, billing: { state: "free" } });
  }

  /** stay/1 §4: one unit for each resource category. Names and descriptions are plain text. */
  async function units(conn: Connected) {
    const { rooms } = await listingOf(conn);
    return json(200, {
      units: rooms.map((r) => ({
        id: r.id,
        name: plain(r.name, 120),
        max_guests: r.capacity + r.extraCapacity,
        ...(plain(r.description, 1000) ? { description: plain(r.description, 1000) } : {}),
      })),
    });
  }

  /**
   * stay/1 §5: one entry for every day asked about. A night is open when Mews counts a free resource of the category
   * (services/getAvailability) and the rate has a price for it (rates/getPricing); the price is Mews's gross price of
   * the category for the rate's default occupancy.
   */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const { listing, room } = await roomOf(conn, range.unit);
    const { hotel } = listing;
    const currency = currencyOf(hotel);
    const first = unitStart(range.from, hotel.timeZone);
    const last = unitStart(range.to, hotel.timeZone);
    const api = client(conn.accessToken);
    const [free, priced] = await Promise.all([api.availability(conn.serviceId, first, last), api.pricing(conn.rateId, first, last)]);
    const left = new Map<string, number>();
    const cost = new Map<string, number | null>();
    free.starts.forEach((s, i) => left.set(unitDate(s, hotel.timeZone), free.byCategory.get(room.id)?.[i] ?? 0));
    priced.starts.forEach((s, i) => {
      const a = priced.byCategory.get(room.id)?.[i];
      if (a && a.currency === currency && priced.currency === currency) cost.set(unitDate(s, hotel.timeZone), toMinor(a.gross, currency));
    });
    const days = range.dates.map((date) => {
      const price = cost.get(date);
      return typeof price === "number" && price > 0 && (left.get(date) ?? 0) >= 1 ? { date, available: true, price } : { date, available: false };
    });
    return json(200, { unit: room.id, currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: the binding price of one stay, signed. It is Mews's own price from reservations/price: the
   * reservation's TotalAmount (gross) plus the AdditionalExpenses Mews lists with it, which together are "the price
   * the customer pays" (docs). Nothing is rounded here, and nothing is added up beyond that one sum.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { listing, room } = await roomOf(conn, stay.unit);
    const { hotel, service } = listing;
    const currency = currencyOf(hotel);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: room.id, name: plain(room.name, 120) } };
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout: ["partner_link"] } }) });
    const unknown = (reason: string) => json(200, { state: "unknown", reason });
    if (stay.adults + stay.children > room.capacity + room.extraCapacity) return unavailable("too_many_guests");
    if (service.startMinutes === undefined || service.endMinutes === undefined) return unknown("Mews did not give this service's check-in and check-out times.");
    if (stay.children > 0 && !listing.child) return unknown("Mews has no Child age category for this service.");

    const api = client(conn.accessToken);
    const nights = dayNumber(stay.check_out) - dayNumber(stay.check_in);
    const free = await api.availability(conn.serviceId, unitStart(stay.check_in, hotel.timeZone), unitStart(addDays(stay.check_out, -1), hotel.timeZone));
    const left = free.byCategory.get(room.id);
    if (!left || left.length < nights || left.some((n) => n < 1)) return unavailable("dates_unavailable");

    // The rate's own night-by-night prices, asked at the same time: they say what the stay is made of when they add up to
    // Mews's total exactly, and a failure here only leaves the breakdown out.
    const nightly = api.pricing(conn.rateId, unitStart(stay.check_in, hotel.timeZone), unitStart(addDays(stay.check_out, -1), hotel.timeZone)).catch(() => null);
    let priced;
    try {
      priced = await api.price({
        serviceId: conn.serviceId,
        rateId: conn.rateId,
        categoryId: room.id,
        startUtc: new Date(zonedToUtc(stay.check_in, service.startMinutes, hotel.timeZone)).toISOString(),
        endUtc: new Date(zonedToUtc(stay.check_out, service.endMinutes, hotel.timeZone)).toISOString(),
        adultId: listing.adult.id,
        adults: stay.adults,
        ...(listing.child ? { childId: listing.child.id } : {}),
        children: stay.children,
      });
    } catch (e) {
      // Mews said no to pricing this stay (a rule of the rate or the property): it is not a price, and not a "no".
      if (e instanceof Refused) return unknown("Mews would not price this stay.");
      throw e;
    }
    const parts = [priced.total, ...priced.expenses.map((x) => x.amount)];
    if (parts.some((a) => a.currency !== currency)) return unknown("Mews priced this stay in another currency than the property's.");
    const minors = parts.map((a) => toMinor(a.gross, currency));
    if (minors.some((m) => m === null)) return unknown("Mews gave a price that cannot be passed on exactly.");
    const total = (minors as number[]).reduce((sum, m) => sum + m, 0);
    // A stay Mews prices at nothing is a night nobody priced, not a free night.
    if (!Number.isSafeInteger(total) || (minors[0] as number) <= 0 || total <= 0) return unknown("Mews gave a total that cannot be passed on.");
    // What the total holds besides the stay itself: the additional expenses Mews listed (a city tax, for one).
    const adjustments = priced.expenses.flatMap((x, i) => {
      const amount = minors[i + 1] as number;
      return amount !== 0 ? [{ label: plain(labelOf(x.type), 60), amount }] : [];
    });

    const breakdown = await breakdownOf(await nightly, room.id, currency, hotel.timeZone, minors[0] as number);
    const target = linkTarget(conn.bookingUrl, { ...stay, unit: room.id });
    if (!target) return unknown("The booking page of this connection cannot be linked to.");
    const link = kit.links.mint(conn, target, kit.now() + LINK_MS);
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency, agent_total: total, minor_unit: true, exact: true, ...(breakdown ? { breakdown } : {}), ...(adjustments.length && adjustments.every((a) => a.label) ? { adjustments } : {}) },
        rules: { check_in_time: hhmm(service.startMinutes), check_out_time: hhmm(service.endMinutes) },
        booking: { checkout: ["partner_link"], direct_booking_url: link },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: partner_link only. The guest books and pays on the property's Mews Booking Engine or the business's page. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    if (body.method !== "partner_link") throw bad("This adapter books with partner_link only: the guest books on the property's own booking page.");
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
export const mews: AdapterModule = { id: "mews", create: (env, deps) => createMews(env, deps), needs: { env: ["MEWS_CLIENT_TOKEN"] } };
