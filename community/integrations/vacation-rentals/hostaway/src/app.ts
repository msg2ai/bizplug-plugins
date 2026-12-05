/**
 * The stay/1 adapter for Hostaway (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer. What is remembered is Hostaway's access token for an account id and secret, sealed, so that it is made
 * once and reused, as Hostaway asks.
 *
 * Guests book on the business's own booking page (partner_link). Hostaway's API documents no hold and no request
 * that the host accepts for a direct booking, so the adapter makes no reservation (README: Not built, and why).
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
import { CredentialsRefused, HostawayClient, HostawayTokens, Refused, type Access, type HostawayDay, type HostawayListing, type TokenShelf } from "./hostaway.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else.
 */
export type Connection = {
  /** The Hostaway account id (the client_id of Hostaway's token call). */
  accountId: string;
  /** The API key (client secret) made in Hostaway under Settings > Hostaway API. */
  apiKey: string;
  /** Only these listings; empty is every active listing of the account (the first 50). */
  listingIds: number[];
  /** The business's own booking page, with placeholders (README: Connect a business). */
  bookingUrl: string;
  /** The one currency the offered listings are priced in. */
  currency: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number }; sleep?: (ms: number) => Promise<void> };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The account's listings are read again once they are this old. */
const LISTING_MS = 60_000;
const MAX_REMEMBERED = 2_000;

type Unit = HostawayListing & { unit: string };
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

/** Why a stay cannot be had by the calendar, or null when it can; undefined when the calendar does not say. */
export function stayProblem(days: Map<string, HostawayDay>, checkIn: string, checkOut: string): string | null | undefined {
  const a = dayNumber(checkIn);
  const b = dayNumber(checkOut);
  for (let n = a; n < b; n++) {
    const d = days.get(isoDay(n));
    if (!d) return undefined;
    if (!d.isAvailable) return "dates_unavailable";
  }
  const first = days.get(checkIn)!;
  if (first.closedOnArrival) return "closed_to_arrival";
  if (days.get(checkOut)?.closedOnDeparture) return "closed_to_departure";
  if (first.minimumStay && b - a < first.minimumStay) return "below_minimum_stay";
  if (first.maximumStay && b - a > first.maximumStay) return "above_maximum_stay";
  return null;
}

const hour = (h: number | undefined) => (h === undefined ? undefined : `${String(h).padStart(2, "0")}:00`);

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);

  /** Hostaway's tokens, one per account id and secret, sealed in the store under a keyed name of the two. */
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
  const apiDeps = { api: cfg.api, fetch: kit.fetch, now: kit.now, shelf, log: cfg.name, ...(deps.sleep ? { sleep: deps.sleep } : {}) };
  const tokens = new HostawayTokens(apiDeps);
  const client = (c: { accountId: string; apiKey: string }) => {
    const cred = { name: kit.secrets.name(c.accountId, c.apiKey), ...c };
    return new HostawayClient(apiDeps, (refused) => tokens.token(cred, refused));
  };

  // ---------- what Hostaway says about an account ----------

  /** The listings stay/1 can offer: an id it allows, a name, a capacity, a currency that can be passed on. */
  async function readListing(c: { accountId: string; apiKey: string; listingIds: number[] }): Promise<Listing & { all: HostawayListing[] }> {
    const all = await client(c).listings();
    const chosen = c.listingIds.length ? all.filter((l) => c.listingIds.includes(l.id)) : all;
    const good = chosen.filter((l) => UNIT_ID.test(String(l.id)) && plain(l.name, 120) && l.personCapacity >= 1 && priceable(l.currencyCode));
    return { all, units: good.slice(0, MAX_UNITS).map((l) => ({ ...l, unit: String(l.id) })), leftOut: chosen.length - good.length };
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
    // Only the listings in the connection's currency: BizPlug takes one per plug-in.
    return keep(conn.id, readListing(conn).then((l) => ({ units: l.units.filter((u) => u.currencyCode === conn.currency), leftOut: l.leftOut })));
  }
  async function unitOf(conn: Connected, unit: string) {
    const u = (await listingOf(conn)).units.find((x) => x.unit === unit);
    if (!u) throw new AdapterError("not_found", "No such unit on this connection.");
    return u;
  }

  const labelOf = (n: number, currency: string) => cap(`Hostaway: ${n} listing${n === 1 ? "" : "s"} in ${currency}`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the account id and API key, checked with Hostaway before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
    const accountId = typeof f.account_id === "string" ? f.account_id.trim() : "";
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    if (!/^[1-9]\d{0,11}$/.test(accountId)) throw bad("A Hostaway account id (a number) is required.");
    // Printable characters only: the key goes into a form body.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Hostaway API key is required.");
    const ids = typeof f.listing_ids === "string" ? [...new Set(f.listing_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (ids.some((x) => !/^[1-9]\d{0,11}$/.test(x)) || ids.length > MAX_UNITS) throw bad(`listing_ids must be up to ${MAX_UNITS} Hostaway listing ids (numbers), separated by commas.`);
    const listingIds = ids.map(Number);

    // Guests book on the business's own page: without one there is no way to book, so it is required.
    const bookingUrl = typeof f.booking_url === "string" ? f.booking_url.trim() : "";
    const saved = bookingHost(bookingUrl);
    if (!bookingUrl || bookingUrl.length > 1000 || !saved) throw bad("booking_url is required: an https address whose host is written out, without placeholders.");
    let sample: URL;
    try {
      sample = new URL(bookingPage(bookingUrl, { unit: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
    } catch {
      throw bad("booking_url must be a web address.");
    }
    if (sample.protocol !== "https:" || sample.username || sample.password || sample.port || sample.hostname !== saved) throw bad("booking_url must be an https address without a port, a user name or a password.");

    let found: Awaited<ReturnType<typeof readListing>>;
    try {
      found = await readListing({ accountId, apiKey, listingIds });
    } catch (e) {
      if (e instanceof CredentialsRefused) throw bad("Hostaway does not take this account id and API key.");
      if (e instanceof Refused) throw bad(`Hostaway refused to list this account's listings (${e.answered}).`);
      throw e;
    }
    const missing = listingIds.filter((x) => !found.all.some((l) => l.id === x));
    if (missing.length) throw bad(`Hostaway has no active listing ${missing.slice(0, 5).join(", ")} on this account.`);
    const unusable = listingIds.filter((x) => !found.units.some((u) => u.id === x));
    if (unusable.length) throw bad(`These listings have no guest capacity, or a currency this adapter cannot pass on safely (see its README): ${unusable.slice(0, 5).join(", ")}.`);
    if (!found.units.length) throw bad(found.all.length ? "None of this account's listings has a currency whose amounts this adapter can pass on safely (see its README)." : "This Hostaway account has no active listing with a guest capacity.");
    const currencies = [...new Set(found.units.map((u) => u.currencyCode))].sort();
    if (currencies.length > 1) throw bad(`These listings are in more than one currency (${currencies.join(", ")}). A BizPlug plug-in takes one: give the listing ids of the listings in one currency.`);
    const currency = currencies[0];
    const conn: Connected = { id: kit.tokens.newId(), accountId, apiKey, listingIds, bookingUrl, currency };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve({ units: found.units, leftOut: found.leftOut }));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found.units.length, currency) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Hostaway, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, { ok: units.length > 0, label: labelOf(units.length, conn.currency), units: units.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names and descriptions are plain text. */
  async function units(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, {
      units: units.map((u) => ({
        id: u.unit,
        name: plain(u.name, 120),
        max_guests: u.personCapacity,
        ...(u.bedroomsNumber !== undefined ? { bedrooms: u.bedroomsNumber } : {}),
        ...(u.bathroomsNumber !== undefined ? { bathrooms: u.bathroomsNumber } : {}),
        ...(plain(u.description, 1000) ? { description: plain(u.description, 1000) } : {}),
      })),
    });
  }

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const u = await unitOf(conn, range.unit);
    const days = new Map((await client(conn).calendar(u.id, range.from, range.to)).map((d) => [d.date, d]));
    return json(200, {
      unit: u.unit,
      currency: conn.currency,
      minor_unit: true,
      days: range.dates.map((date) => {
        const d = days.get(date);
        const price = d?.isAvailable ? toMinor(d.price, conn.currency) : null;
        const extra = {
          ...(d?.minimumStay && d.minimumStay > 1 ? { min_nights: d.minimumStay } : {}),
          ...(d?.closedOnArrival ? { closed_to_arrival: true } : {}),
          ...(d?.closedOnDeparture ? { closed_to_departure: true } : {}),
        };
        return price !== null && price > 0 ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
      }),
    });
  }

  /**
   * stay/1 §6: Hostaway's own total for one stay, signed. The calendar says first whether the stay can be had (the
   * documentation does not say what the price call answers for a stay it forbids); the total is Hostaway's.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const u = await unitOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: u.unit, name: plain(u.name, 120) } };
    const checkout = ["partner_link"];
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > u.personCapacity) return unavailable("too_many_guests");

    const api = client(conn);
    const days = new Map((await api.calendar(u.id, stay.check_in, stay.check_out)).map((d) => [d.date, d]));
    const problem = stayProblem(days, stay.check_in, stay.check_out);
    if (problem === undefined) return json(200, { state: "unknown", reason: "Hostaway's calendar did not cover every night of the stay." });
    if (problem) return unavailable(problem);

    let price;
    try {
      price = await api.price(u.id, stay.check_in, stay.check_out, stay.adults + stay.children);
    } catch (e) {
      // Hostaway refused to price the stay: what it means is not documented, so nothing is said about the stay.
      if (e instanceof Refused) return json(200, { state: "unknown", reason: "Hostaway did not price this stay." });
      throw e;
    }
    const total = toMinor(price.totalPrice, conn.currency);
    if (total === null || total <= 0) return json(200, { state: "unknown", reason: "Hostaway gave a price that cannot be passed on exactly." });

    // What the total is made of, only where it adds up exactly: never a line that is not Hostaway's.
    const included = price.components.filter((c) => c.included).map((c) => ({ ...c, amount: toMinor(c.total, conn.currency) }));
    const exact = included.length > 0 && included.every((c) => c.amount !== null) && included.reduce((s, c) => s + (c.amount as number), 0) === total;
    const adjustments = exact ? included.filter((c) => c.type !== "price").map((c) => ({ label: plain(c.title, 60) || plain(c.name, 60), amount: c.amount as number })) : [];
    const nights: { date: string; nightly_rate: number | null }[] = [];
    for (let n = dayNumber(stay.check_in); n < dayNumber(stay.check_out); n++) nights.push({ date: isoDay(n), nightly_rate: toMinor(days.get(isoDay(n))?.price, conn.currency) });
    const base = included.filter((c) => c.type === "price").reduce((s, c) => s + (c.amount ?? NaN), 0);
    const breakdown = exact && nights.every((x) => x.nightly_rate !== null) && nights.reduce((s, x) => s + (x.nightly_rate as number), 0) === base ? nights : [];

    const target = new URL(bookingPage(conn.bookingUrl, { ...stay, unit: u.unit }));
    // Only ever to the host the business saved.
    if (target.protocol !== "https:" || target.hostname !== bookingHost(conn.bookingUrl)) return json(200, { state: "unknown", reason: "The saved booking page cannot be linked to." });
    const link = kit.links.mint(conn, target.toString(), kit.now() + LINK_MS);
    const rules = { ...(hour(u.checkInTimeStart) ? { check_in_time: hour(u.checkInTimeStart) } : {}), ...(hour(u.checkOutTime) ? { check_out_time: hour(u.checkOutTime) } : {}) };
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: {
          currency: conn.currency,
          agent_total: total,
          minor_unit: true,
          exact: true,
          ...(breakdown.length ? { breakdown } : {}),
          ...(adjustments.length && adjustments.every((a) => a.label) ? { adjustments } : {}),
        },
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
    // Hostaway's access token is the account's, shared by its other connections: it is not revoked here.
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
export const adapter: AdapterModule = { id: "hostaway", create: (env, deps) => createAdapter(env, deps) };
