/**
 * The stay/1 adapter for Apaleo (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer. What is remembered is Apaleo's access token for a client id and secret, sealed, so that it is made once an
 * hour and reused, as Apaleo asks.
 *
 * Guests book on the business's own booking page (partner_link). Apaleo's booking call creates a reservation that
 * the hotel did not accept first, takes the guest's details and is not a hold or a request (README: Not built, and
 * why), so the adapter makes no reservation and never calls it.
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
import { loadConfig } from "./config.ts";
import { ApaleoClient, ApaleoTokens, CredentialsRefused, Refused, type Access, type ApaleoOffer, type ApaleoProperty, type ApaleoRatePlan, type ApaleoUnitGroup, type TokenShelf } from "./pms.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else.
 */
export type Connection = {
  /** The client id of the simple client the business registered in Apaleo (Apps > Connected apps). */
  clientId: string;
  /** Its client secret. */
  clientSecret: string;
  /** The Apaleo property offered, e.g. "MUC". */
  propertyId: string;
  /** The code of the rate plan guests are quoted, e.g. "FLEX": one rate plan per unit group carries it. */
  ratePlanCode: string;
  /** Only these unit groups; empty is every bedroom unit group that has that rate plan (the first 50). */
  unitGroupIds: string[];
  /** The business's own booking page, with placeholders (README: Connect a business). */
  bookingUrl: string;
  /** The property's currency. */
  currency: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number } };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The property's unit groups and rate plans are read again once they are this old. */
const UNITS_MS = 60_000;
const MAX_REMEMBERED = 2_000;

type Unit = ApaleoUnitGroup & { unit: string; ratePlan: ApaleoRatePlan };
type Listing = { property: ApaleoProperty; units: Unit[]; leftOut: number };

const PLACEHOLDER = /\{(unit|property_id|check_in|check_out|adults|children|guests)\}/g;

/** The business's booking page for one stay: its placeholders filled in. A page without placeholders is used as is. */
export function bookingPage(template: string, s: { unit: string; property_id: string; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = { unit: s.unit, property_id: s.property_id, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
  return template.replace(PLACEHOLDER, (_, k: string) => encodeURIComponent(values[k]));
}

/** The host of a saved booking page, or null when it is not https or its host is not written out. */
export function bookingHost(template: string): string | null {
  const t = template.trim();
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

/**
 * What Apaleo's validation messages (`validationMessages[].code`, the Booking API's OfferValidationMessageModel) say
 * about a stay that cannot be booked: a reason stay/1 can sign, or null for a code that says nothing about the stay.
 */
const UNAVAILABLE: Record<string, string> = {
  UnitGroupFullyBooked: "dates_unavailable",
  BlockFullyBooked: "dates_unavailable",
  RatesNotSet: "dates_unavailable",
  UnitGroupCapacityExceeded: "too_many_guests",
  RatePlanRestrictionsViolated: "restrictions_not_met",
  RateRestrictionsViolated: "restrictions_not_met",
};
export function unavailableReason(problems: string[]): string | null {
  for (const p of problems) if (UNAVAILABLE[p]) return UNAVAILABLE[p];
  return null;
}

/** "17:00:00" as the contract writes a time of day, or undefined. */
const clock = (t: string | undefined) => (t && /^([01]\d|2[0-3]):[0-5]\d/.test(t) ? t.slice(0, 5) : undefined);

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);

  /** Apaleo's tokens, one per client id and secret, sealed in the store under a keyed name of the two. */
  const tokenKey = (name: string) => `token:${name}`;
  const shelf: TokenShelf = {
    async read(name) {
      const text = await kit.secrets.get(tokenKey(name));
      if (!text) return null;
      try {
        const a = JSON.parse(text) as Access;
        return typeof a.token === "string" && a.token && Number.isFinite(a.expiresAt) && Number.isFinite(a.at) ? a : null;
      } catch {
        return null;
      }
    },
    write: (name, access, ttlMs) => kit.secrets.set(tokenKey(name), JSON.stringify(access), ttlMs),
  };
  const apiDeps = { api: cfg.api, identity: cfg.identity, fetch: kit.fetch, now: kit.now, shelf, log: cfg.name };
  const tokens = new ApaleoTokens(apiDeps);
  const client = (c: { clientId: string; clientSecret: string }) => {
    const cred = { name: kit.secrets.name(c.clientId, c.clientSecret), ...c };
    return new ApaleoClient(apiDeps, (refused) => tokens.token(cred, refused));
  };

  // ---------- what Apaleo says about a property ----------

  /** The units stay/1 can offer: a bedroom unit group with a capacity and the rate plan of the chosen code. */
  async function readListing(c: { clientId: string; clientSecret: string; propertyId: string; ratePlanCode: string; unitGroupIds: string[] }): Promise<Listing & { all: ApaleoUnitGroup[] }> {
    const api = client(c);
    const [property, groups, plans] = await Promise.all([api.property(c.propertyId), api.unitGroups(c.propertyId), api.ratePlans(c.propertyId, c.ratePlanCode)]);
    const planOf = new Map<string, ApaleoRatePlan>();
    // One rate plan per unit group; should Apaleo list two for one group, none is guessed: the group is left out.
    const twice = new Set<string>();
    for (const p of plans) {
      if (planOf.has(p.unitGroupId)) twice.add(p.unitGroupId);
      else planOf.set(p.unitGroupId, p);
    }
    const chosen = c.unitGroupIds.length ? groups.filter((g) => c.unitGroupIds.includes(g.id)) : groups;
    const good = chosen.filter((g) => UNIT_ID.test(g.id) && plain(g.name, 120) && planOf.has(g.id) && !twice.has(g.id));
    return { all: groups, property, units: good.slice(0, MAX_UNITS).map((g) => ({ ...g, unit: g.id, ratePlan: planOf.get(g.id)! })), leftOut: chosen.length - good.length };
  }

  /** Read once a minute for each connection: BizPlug's twenty calendars at once wait for one reading. */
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
    if (hit && kit.now() - hit.at < UNITS_MS) return hit.value;
    return keep(conn.id, readListing(conn).then((l) => ({ property: l.property, units: l.units, leftOut: l.leftOut })));
  }
  async function unitOf(conn: Connected, unit: string) {
    const l = await listingOf(conn);
    const u = l.units.find((x) => x.unit === unit);
    if (!u) throw new AdapterError("not_found", "No such unit on this connection.");
    return { unit: u, property: l.property };
  }

  const labelOf = (property: string, n: number) => cap(`Apaleo: ${property} (${n} room type${n === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the client id and secret, checked with Apaleo before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
    const str = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const clientId = str("client_id");
    const clientSecret = str("client_secret");
    // A colon would end the user name of the Basic header; the secret is printable characters only.
    if (!/^[A-Za-z0-9_.-]{3,100}$/.test(clientId)) throw bad("An Apaleo client ID is required (letters, digits, - and _; shown in Apps > Connected apps).");
    if (!clientSecret || clientSecret.length > 512 || /[^\x21-\x7e]/.test(clientSecret)) throw bad("An Apaleo client secret is required.");
    const ratePlanCode = str("rate_plan_code");
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(ratePlanCode)) throw bad("rate_plan_code is required: the code of the rate plan guests are quoted, as shown in Apaleo (for example FLEX).");
    const ids = str("unit_group_ids") ? [...new Set(str("unit_group_ids").split(/[\s,]+/).filter(Boolean))] : [];
    if (ids.some((x) => !UNIT_ID.test(x)) || ids.length > MAX_UNITS) throw bad(`unit_group_ids must be up to ${MAX_UNITS} Apaleo unit group IDs (for example MUC-DBL), separated by commas.`);

    // Guests book on the business's own page: without one there is no way to book, so it is required.
    const bookingUrl = str("booking_url");
    const saved = bookingHost(bookingUrl);
    if (!bookingUrl || bookingUrl.length > 1000 || !saved) throw bad("booking_url is required: an https address whose host is written out.");
    let sample: URL;
    try {
      sample = new URL(bookingPage(bookingUrl, { unit: "MUC-DBL", property_id: "MUC", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
    } catch {
      throw bad("booking_url must be a web address.");
    }
    if (sample.protocol !== "https:" || sample.username || sample.password || sample.port || sample.hostname !== saved) throw bad("booking_url must be an https address without a port, a user name or a password.");

    // Which property: the one asked for, or the only one the client opens.
    const api = client({ clientId, clientSecret });
    let all: ApaleoProperty[];
    try {
      all = await api.properties();
    } catch (e) {
      if (e instanceof CredentialsRefused) throw bad("Apaleo does not take this client ID and secret.");
      if (e instanceof Refused) throw bad(`Apaleo refused to list the properties this client opens (${e.answered}); check its permissions (see this adapter's README).`);
      throw e;
    }
    let propertyId = str("property_id");
    if (propertyId && !/^[A-Za-z0-9_-]{1,30}$/.test(propertyId)) throw bad("property_id must be an Apaleo property ID (for example MUC).");
    if (!propertyId) {
      if (all.length > 1) throw bad(`This client opens ${all.length} properties: give property_id, one of ${all.slice(0, 10).map((p) => `${p.id} (${cap(p.name, 40)})`).join(", ")}.`);
      if (!all.length) throw bad("This Apaleo client opens no property: give it access to at least one under Property access.");
      propertyId = all[0].id;
    } else if (!all.some((p) => p.id === propertyId)) {
      throw bad(`This client does not open the property ${propertyId}${all.length ? `; it opens ${all.slice(0, 10).map((p) => p.id).join(", ")}` : ""}.`);
    }

    let found: Awaited<ReturnType<typeof readListing>>;
    try {
      found = await readListing({ clientId, clientSecret, propertyId, ratePlanCode, unitGroupIds: ids });
    } catch (e) {
      if (e instanceof CredentialsRefused) throw bad("Apaleo does not take this client ID and secret.");
      if (e instanceof Refused) throw bad(`Apaleo refused to read the property's room types and rate plans (${e.answered}); check the client's scopes or permissions (see this adapter's README).`);
      throw e;
    }
    if (!priceable(found.property.currency)) throw bad(`This property's currency (${found.property.currency}) is one whose amounts this adapter cannot pass on safely (see its README).`);
    const missing = ids.filter((x) => !found.all.some((g) => g.id === x));
    if (missing.length) throw bad(`Apaleo has no bedroom unit group ${missing.slice(0, 5).join(", ")} at ${propertyId}.`);
    const unusable = ids.filter((x) => !found.units.some((u) => u.id === x));
    if (unusable.length) throw bad(`These unit groups have no guest capacity, or no bookable rate plan with the code ${ratePlanCode} on the Ibe channel: ${unusable.slice(0, 5).join(", ")}.`);
    if (!found.units.length) throw bad(`No bedroom unit group of ${propertyId} has a bookable rate plan with the code ${ratePlanCode} sold on the Ibe channel (not a promo or company rate, over night).`);
    const conn: Connected = { id: kit.tokens.newId(), clientId, clientSecret, propertyId, ratePlanCode, unitGroupIds: ids, bookingUrl, currency: found.property.currency };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve({ property: found.property, units: found.units, leftOut: found.leftOut }));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found.property.name, found.units.length) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Apaleo, so a client that stopped working shows here (401). */
  async function status(conn: Connected) {
    const { property, units } = await listingOf(conn);
    return json(200, { ok: units.length > 0, label: labelOf(property.name, units.length), units: units.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names and descriptions are plain text. */
  async function units(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, {
      units: units.map((u) => ({
        id: u.unit,
        name: plain(u.name, 120),
        max_guests: u.maxPersons,
        ...(plain(u.description, 1000) ? { description: plain(u.description, 1000) } : {}),
      })),
    });
  }

  /**
   * stay/1 §5: one entry for every day asked about, in order. A day is open only with a price: a night Apaleo can
   * still sell (availability) and whose rate plan has a rate that is not closed. The price is the rate plan's own
   * rate for the first occupancy; only a quote is binding.
   */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const { unit } = await unitOf(conn, range.unit);
    const api = client(conn);
    const [sellable, rates] = await Promise.all([api.sellable(conn.propertyId, unit.unit, range.from, range.to), api.rates(unit.ratePlan.id, range.from, range.to)]);
    const byDate = new Map(rates.map((r) => [r.date, r]));
    return json(200, {
      unit: unit.unit,
      currency: conn.currency,
      minor_unit: true,
      days: range.dates.map((date) => {
        const r = byDate.get(date);
        const open = (sellable.get(date) ?? 0) > 0 && r !== undefined && !r.closed;
        const price = open ? toMinor(r.price, conn.currency) : null;
        const extra = {
          ...(r?.minLengthOfStay && r.minLengthOfStay > 1 ? { min_nights: r.minLengthOfStay } : {}),
          ...(r?.closedOnArrival ? { closed_to_arrival: true } : {}),
          ...(r?.closedOnDeparture ? { closed_to_departure: true } : {}),
        };
        return price !== null && price > 0 ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
      }),
    });
  }

  /**
   * stay/1 §6: Apaleo's own total for one stay, signed. The offer says itself whether the stay can be had
   * (`includeUnavailable`: the validation messages that make it not bookable). Nothing is added to the total: an
   * offer that carries city tax, fees or mandatory services on top of it is not quoted (README: The total).
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { unit } = await unitOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: unit.unit, name: plain(unit.name, 120) } };
    const checkout = ["partner_link"];
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    const unknown = (reason: string) => json(200, { state: "unknown", reason });
    if (stay.adults + stay.children > unit.maxPersons) return unavailable("too_many_guests");
    // Apaleo prices a child by age and stay/1 does not carry the age: a price without it may be wrong.
    if (stay.children > 0) return unknown("Apaleo prices children by age, which this request does not carry.");

    const offers = await client(conn).offers(conn.propertyId, unit.unit, stay.check_in, stay.check_out, stay.adults);
    const offer: ApaleoOffer | undefined = offers.find((o) => o.unitGroupId === unit.unit && o.ratePlanId === unit.ratePlan.id);
    if (!offer) return unknown("Apaleo made no offer for this room type and rate plan.");
    if (offer.problems.length) {
      const why = unavailableReason(offer.problems);
      return why ? unavailable(why) : unknown("Apaleo's offer for this stay cannot be booked as set up.");
    }
    if (offer.extras.fees || offer.extras.cityTaxes || offer.extras.services) {
      return unknown("Apaleo adds city tax, fees or services to this offer's total; the adapter signs only a total it can pass on whole.");
    }
    const total = offer.currency === conn.currency ? toMinor(offer.total, conn.currency) : null;
    if (total === null || total <= 0) return unknown("Apaleo gave a price that cannot be passed on exactly.");

    // The nights of the offer, only where they are the stay's nights and add up to the total exactly.
    const expected: string[] = [];
    for (let n = dayNumber(stay.check_in); n < dayNumber(stay.check_out); n++) expected.push(isoDay(n));
    const nights = offer.nights.map((n) => ({ date: n.date, nightly_rate: toMinor(n.amount, conn.currency) }));
    const exact = nights.length === expected.length && nights.every((n, i) => n.date === expected[i] && n.nightly_rate !== null) && nights.reduce((s, n) => s + (n.nightly_rate as number), 0) === total;

    const target = new URL(bookingPage(conn.bookingUrl, { ...stay, unit: unit.unit, property_id: conn.propertyId }));
    // Only ever to the host the business saved.
    if (target.protocol !== "https:" || target.hostname !== bookingHost(conn.bookingUrl)) return unknown("The saved booking page cannot be linked to.");
    const link = kit.links.mint(conn, target.toString(), kit.now() + LINK_MS);
    const rules = { ...(clock(unit.ratePlan.checkIn) ? { check_in_time: clock(unit.ratePlan.checkIn) } : {}), ...(clock(unit.ratePlan.checkOut) ? { check_out_time: clock(unit.ratePlan.checkOut) } : {}) };
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency: conn.currency, agent_total: total, minor_unit: true, exact: true, ...(exact ? { breakdown: nights } : {}) },
        ...(Object.keys(rules).length ? { rules } : {}),
        booking: { checkout, direct_booking_url: link },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: partner_link only. The guest books and pays on the business's own page. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    if (body.method !== "partner_link") throw bad("This adapter books with partner_link only: the business's own booking page takes the booking and the payment.");
    const stay = kit.read.stay(body);
    const { offer } = kit.offers.read(conn, body.offer);
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    const link = (offer.booking as { direct_booking_url?: unknown } | undefined)?.direct_booking_url;
    if (kit.offers.validUntil(offer) <= kit.now() || typeof link !== "string") throw bad("The quote has expired; ask for a new one.");
    return json(200, { state: "redirect", url: link });
  }

  const handle = createStayApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    // Apaleo's access token is the client's, shared by its other connections: it is not revoked here.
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

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "apaleo", create: (env, deps) => createAdapter(env, deps) };
