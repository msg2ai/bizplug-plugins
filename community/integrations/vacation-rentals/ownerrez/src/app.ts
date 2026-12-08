/**
 * The stay/1 adapter for OwnerRez (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer, and nothing of OwnerRez's is kept.
 *
 * Guests book on the business's own booking page, or on the property's own OwnerRez page (partner_link). OwnerRez's
 * API can make a booking but cannot record a payment on it and has no hold that ends by itself, so the adapter makes
 * no reservation (README: Not built, and why).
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
  publicHttps,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { CredentialsRefused, OwnerRezClient, Refused, type Auth, type OwnerRezNight, type OwnerRezProperty } from "./ownerrez.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else.
 */
export type Connection = {
  /** How the adapter signs in to the OwnerRez account: today its email and a personal access token. */
  auth: Auth;
  /** Only these properties; empty is every active property of the account (the first 50). */
  propertyIds: number[];
  /** The business's own booking page, with placeholders; empty sends guests to each property's own page. */
  bookingUrl: string;
  /** The one currency the offered properties are priced in. */
  currency: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number } };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The account's properties are read again once they are this old. */
const LISTING_MS = 60_000;
const MAX_REMEMBERED = 2_000;

type Unit = OwnerRezProperty & { unit: string };
type Listing = { units: Unit[]; leftOut: number };

const PLACEHOLDER = /\{(unit|check_in|check_out|adults|children|guests)\}/g;

/** The business's booking page for one stay: its placeholders filled in. A page without placeholders is used as is. */
export function bookingPage(template: string, s: { unit: string; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = { unit: s.unit, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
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
 * Why a stay cannot be had by the calendar, or null when it can; undefined when the calendar does not say (OwnerRez
 * leaves out a night it has no data for). `nights` covers check_in to check_out, both included.
 */
export function stayProblem(nights: Map<string, OwnerRezNight>, checkIn: string, checkOut: string): string | null | undefined {
  const a = dayNumber(checkIn);
  const b = dayNumber(checkOut);
  for (let n = a; n < b; n++) {
    const d = nights.get(isoDay(n));
    if (!d) return undefined;
    // "A night marked available may still be unbookable when rules disallow the stay."
    if (d.status !== "available" || d.stayDisallowed) return "dates_unavailable";
  }
  const first = nights.get(checkIn)!;
  if (first.arrivalDisallowed) return "closed_to_arrival";
  // The rule is on the date a stay would leave on: "a stay cannot check out on the morning of this date".
  if (nights.get(checkOut)?.departureDisallowed) return "closed_to_departure";
  if (first.minNights && b - a < first.minNights) return "below_minimum_stay";
  if (first.maxNights && b - a > first.maxNights) return "above_maximum_stay";
  return null;
}

/** What OwnerRez calls a kind of charge, for a line that has no description of its own. */
const CHARGE_LABEL: Record<string, string> = { surcharge: "Fee", surcharge_other: "Fee", tax: "Tax", tax_other: "Tax" };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const apiDeps = { api: cfg.api, userAgent: cfg.userAgent, fetch: kit.fetch, now: kit.now };
  const client = (c: { auth: Auth }) => new OwnerRezClient(apiDeps, c.auth);

  // ---------- what OwnerRez says about an account ----------

  /** Where a guest books a property: the business's own page when it gave one, else the property's own page. */
  const linkable = (p: OwnerRezProperty, bookingUrl: string) => Boolean(bookingUrl) || publicHttps(p.publicUrl) !== null;

  /** The properties stay/1 can offer: an id it allows, a name, a capacity, a currency that can be passed on, a page to book on. */
  async function readListing(c: { auth: Auth; propertyIds: number[]; bookingUrl: string }): Promise<Listing & { all: OwnerRezProperty[] }> {
    const all = await client(c).properties();
    const chosen = c.propertyIds.length ? all.filter((p) => c.propertyIds.includes(p.id)) : all;
    const good = chosen.filter((p) => UNIT_ID.test(String(p.id)) && plain(p.name, 120) && priceable(p.currency) && linkable(p, c.bookingUrl));
    return { all, units: good.slice(0, MAX_UNITS).map((p) => ({ ...p, unit: String(p.id) })), leftOut: chosen.length - good.length };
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
    if (hit && kit.now() - hit.at < LISTING_MS) return hit.value;
    // Only the properties in the connection's currency: BizPlug takes one per plug-in.
    return keep(conn.id, readListing(conn).then((l) => ({ units: l.units.filter((u) => u.currency === conn.currency), leftOut: l.leftOut })));
  }
  async function unitOf(conn: Connected, unit: string) {
    const u = (await listingOf(conn)).units.find((x) => x.unit === unit);
    if (!u) throw new AdapterError("not_found", "No such unit on this connection.");
    return u;
  }

  const labelOf = (n: number, currency: string) => cap(`OwnerRez: ${n} ${n === 1 ? "property" : "properties"} in ${currency}`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the email and personal access token, checked with OwnerRez before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
    const email = typeof f.email === "string" ? f.email.trim() : "";
    const token = typeof f.token === "string" ? f.token.trim() : "";
    // The two travel as "email:token" in HTTP Basic: no colon in the email, printable characters only.
    if (!email || email.length > 200 || !/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(email) || /[^\x21-\x7e]/.test(email)) throw bad("The email address of the OwnerRez account is required.");
    if (!/^pt_[\x21-\x7e]{1,253}$/.test(token)) throw bad("An OwnerRez personal access token is required: it starts with pt_.");
    const ids = typeof f.property_ids === "string" ? [...new Set(f.property_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (ids.some((x) => !/^[1-9]\d{0,11}$/.test(x)) || ids.length > MAX_UNITS) throw bad(`property_ids must be up to ${MAX_UNITS} OwnerRez property ids (numbers), separated by commas.`);
    const propertyIds = ids.map(Number);

    // The business's own booking page is optional: without it a guest is sent to each property's own page.
    const bookingUrl = typeof f.booking_url === "string" ? f.booking_url.trim() : "";
    if (bookingUrl) {
      const saved = bookingHost(bookingUrl);
      if (bookingUrl.length > 1000 || !saved) throw bad("booking_url must be an https address whose host is written out, without placeholders.");
      let sample: URL;
      try {
        sample = new URL(bookingPage(bookingUrl, { unit: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
      } catch {
        throw bad("booking_url must be a web address.");
      }
      if (sample.protocol !== "https:" || sample.username || sample.password || sample.port || sample.hostname !== saved) throw bad("booking_url must be an https address without a port, a user name or a password.");
    }

    const auth: Auth = { kind: "pat", email, token };
    let found: Awaited<ReturnType<typeof readListing>>;
    try {
      found = await readListing({ auth, propertyIds, bookingUrl });
    } catch (e) {
      if (e instanceof CredentialsRefused) throw bad("OwnerRez does not take this email and personal access token.");
      if (e instanceof Refused) throw bad(`OwnerRez refused to list this account's properties (${e.answered}${e.reason ? ` ${e.reason}` : ""}).`);
      throw e;
    }
    const missing = propertyIds.filter((x) => !found.all.some((p) => p.id === x));
    if (missing.length) throw bad(`OwnerRez has no active property ${missing.slice(0, 5).join(", ")} on this account.`);
    const unusable = propertyIds.filter((x) => !found.units.some((u) => u.id === x));
    if (unusable.length) throw bad(`These properties have a currency this adapter cannot pass on safely, or no public page to book on (see its README): ${unusable.slice(0, 5).join(", ")}.`);
    if (!found.units.length) {
      if (!found.all.length) throw bad("This OwnerRez account has no active property with a number of guests.");
      throw bad(bookingUrl ? "None of this account's properties has a currency whose amounts this adapter can pass on safely (see its README)." : "None of this account's properties can be offered: give booking_url, the page where guests book, or set each property's public website in OwnerRez (see the README).");
    }
    const currencies = [...new Set(found.units.map((u) => u.currency))].sort();
    if (currencies.length > 1) throw bad(`These properties are in more than one currency (${currencies.join(", ")}). A BizPlug plug-in takes one: give the property ids of the properties in one currency.`);
    const currency = currencies[0];
    const conn: Connected = { id: kit.tokens.newId(), auth, propertyIds, bookingUrl, currency };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve({ units: found.units, leftOut: found.leftOut }));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found.units.length, currency) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks OwnerRez, so a token that stopped working shows here (401). */
  async function status(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, { ok: units.length > 0, label: labelOf(units.length, conn.currency), units: units.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names are plain text. */
  async function units(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, {
      units: units.map((u) => ({
        id: u.unit,
        name: plain(u.name, 120),
        max_guests: u.maxGuests,
        ...(u.bedrooms !== undefined ? { bedrooms: u.bedrooms } : {}),
        ...(u.bathrooms !== undefined ? { bathrooms: u.bathrooms } : {}),
        ...(publicHttps(u.publicUrl) ? { url: publicHttps(u.publicUrl)!.toString() } : {}),
      })),
    });
  }

  /** A calendar in another currency than the connection's is not passed on: the property changed since it connected. */
  const otherCurrency = () => new AdapterError("upstream_unavailable", "OwnerRez prices this property in another currency than when it was connected; connect the account again.");

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const u = await unitOf(conn, range.unit);
    const cal = await client(conn).calendar(u.id, range.from, range.to);
    if (cal.currency !== conn.currency) throw otherCurrency();
    const nights = new Map(cal.nights.map((d) => [d.date, d]));
    return json(200, {
      unit: u.unit,
      currency: conn.currency,
      minor_unit: true,
      days: range.dates.map((date) => {
        // A night OwnerRez left out has no data: past the booking window, so not open.
        const d = nights.get(date);
        const price = d && d.status === "available" && !d.stayDisallowed ? toMinor(d.amount, conn.currency) : null;
        const extra = {
          ...(d?.minNights && d.minNights > 1 ? { min_nights: d.minNights } : {}),
          ...(d?.arrivalDisallowed ? { closed_to_arrival: true } : {}),
          ...(d?.departureDisallowed ? { closed_to_departure: true } : {}),
        };
        return price !== null && price > 0 ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
      }),
    });
  }

  /** Where a guest books this stay, or null when there is no page that can be linked to. */
  function bookingTarget(conn: Connected, u: Unit, stay: { check_in: string; check_out: string; adults: number; children: number }): string | null {
    if (!conn.bookingUrl) return publicHttps(u.publicUrl)?.toString() ?? null;
    let target: URL;
    try {
      target = new URL(bookingPage(conn.bookingUrl, { ...stay, unit: u.unit }));
    } catch {
      return null;
    }
    // Only ever to the host the business saved.
    return target.protocol === "https:" && target.hostname === bookingHost(conn.bookingUrl) ? target.toString() : null;
  }

  /**
   * stay/1 §6: OwnerRez's own price for one stay, signed. The calendar says first whether the stay can be had; the
   * price is OwnerRez's test quote for exactly this stay, whose charges are the total (the quote names none).
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const u = await unitOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: u.unit, name: plain(u.name, 120) } };
    const checkout = ["partner_link"];
    const unknown = (reason: string) => json(200, { state: "unknown", reason });
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > u.maxGuests) return unavailable("too_many_guests");

    const api = client(conn);
    // check_out too: the rule that closes a day to departure is on that day.
    const cal = await api.calendar(u.id, stay.check_in, stay.check_out);
    if (cal.currency !== conn.currency) return unknown("OwnerRez prices this property in another currency than when it was connected.");
    const nights = new Map(cal.nights.map((d) => [d.date, d]));
    const problem = stayProblem(nights, stay.check_in, stay.check_out);
    if (problem === undefined) return unknown("OwnerRez's calendar has no data for every night of the stay.");
    if (problem) return unavailable(problem);

    let charges;
    try {
      charges = await api.quote(u.id, stay);
    } catch (e) {
      // OwnerRez refused to price the stay (a rule the calendar does not show, or a request it does not take):
      // nothing is said about the stay.
      if (e instanceof Refused) return unknown("OwnerRez did not price this stay.");
      throw e;
    }
    // Every line read exactly, in minor units: one that cannot be is never rounded into a signed price.
    const lines = charges.map((c) => ({ ...c, minor: toMinor(c.amount, conn.currency) }));
    if (lines.some((c) => c.minor === null)) return unknown("OwnerRez gave a price that cannot be passed on exactly.");
    const total = lines.reduce((s, c) => s + (c.minor as number), 0);
    const rent = lines.filter((c) => c.type === "rent").reduce((s, c) => s + (c.minor as number), 0);
    if (total <= 0 || rent <= 0) return unknown("OwnerRez gave no price for this stay.");

    // What the total is made of: OwnerRez's own lines but the rent, each under its own name.
    const adjustments = lines.filter((c) => c.type !== "rent" && c.minor !== 0).map((c) => ({ label: plain(c.description, 60) || CHARGE_LABEL[c.type] || "Charge", amount: c.minor as number }));
    // The calendar's nightly rates, only where they add up to the quote's rent: they price a one-night stay.
    const rates: { date: string; nightly_rate: number | null }[] = [];
    for (let n = dayNumber(stay.check_in); n < dayNumber(stay.check_out); n++) rates.push({ date: isoDay(n), nightly_rate: toMinor(nights.get(isoDay(n))?.amount, conn.currency) });
    const breakdown = rates.every((x) => x.nightly_rate !== null) && rates.reduce((s, x) => s + (x.nightly_rate as number), 0) === rent ? rates : [];

    const target = bookingTarget(conn, u, stay);
    if (!target) return unknown("There is no booking page to link to for this property.");
    const link = kit.links.mint(conn, target, kit.now() + LINK_MS);
    const rules = { ...(u.checkIn ? { check_in_time: u.checkIn } : {}), ...(u.checkOut ? { check_out_time: u.checkOut } : {}) };
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency: conn.currency, agent_total: total, minor_unit: true, exact: true, ...(breakdown.length ? { breakdown } : {}), ...(adjustments.length ? { adjustments } : {}) },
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
    // The personal access token is the business's own: it ends it in OwnerRez.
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
export const adapter: AdapterModule = { id: "ownerrez", create: (env, deps) => createAdapter(env, deps) };
