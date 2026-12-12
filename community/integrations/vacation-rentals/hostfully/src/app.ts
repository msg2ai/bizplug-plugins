/**
 * The stay/1 adapter for Hostfully (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer, a booking in its id. The one thing remembered is that a quote already became a request, so that one quote
 * makes one.
 *
 * Hostfully's quote endpoint prices a stay but is not documented to say whether the stay is free, so the quote asks
 * the property's calendar as well and signs `unavailable` only for what the calendar says (closed nights, no arrival
 * or departure on a day, minimum and maximum stay). Money is signed only as Hostfully's own `totalAmount`.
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
import { PmsClient, RateLimited, Refused, type Account, type Night, type Room } from "./pms.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else, so there is nothing here to store, back up or leak. Keep it small: a token is at most
 * 2,048 characters.
 */
export type Connection = {
  /** The business's Hostfully agency UID (Agency Settings) and that agency's API key. */
  agencyUid: string;
  apiKey: string;
  /** The business's own booking page. Unset: no booking link is offered. */
  bookingUrl?: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** That a quote became a request is remembered this long: far past the quote's own ten minutes. */
const MADE_MS = 24 * 3600_000;
/** After a request Hostfully may or may not have made, the same quote may be tried again after this long. */
const RETRY_MS = 2 * 60_000;
/** The account and its properties are read again once they are this old. */
const LISTING_MS = 60_000;
const MAX_REMEMBERED = 2_000;
/** An agency UID: letters, digits and hyphens (Hostfully's are UUIDs). */
const AGENCY_UID = /^[A-Za-z0-9-]{8,64}$/;

type Listing = { account: Account; rooms: Room[] };
type Stay = { check_in: string; check_out: string; adults: number; children: number };
type Verdict = { state: "free" } | { state: "unavailable"; reason: string } | { state: "unknown"; reason: string };

/**
 * What the property's calendar says about one stay. A night the calendar leaves out, or a check-out day it does not
 * show, is not guessed at: the verdict is `unknown`. `nights` holds the entries from the check-in to the check-out
 * day, both included.
 */
export function judge(nights: Night[], stay: Stay): Verdict {
  const byDate = new Map(nights.map((n) => [n.date, n]));
  const dates: string[] = [];
  for (let d = dayNumber(stay.check_in); d < dayNumber(stay.check_out); d++) dates.push(isoDay(d));
  const entries = dates.map((d) => byDate.get(d));
  const departure = byDate.get(stay.check_out);
  if (entries.some((e) => !e) || !departure) return { state: "unknown", reason: "Hostfully's calendar did not cover the whole stay." };
  const first = entries[0]!;
  if (entries.some((e) => e!.unavailable)) return { state: "unavailable", reason: "dates_unavailable" };
  if (first.checkIn === false) return { state: "unavailable", reason: "closed_to_arrival" };
  if (departure.checkOut === false) return { state: "unavailable", reason: "closed_to_departure" };
  if (first.minStay !== undefined && dates.length < first.minStay) return { state: "unavailable", reason: "below_minimum_stay" };
  if (first.maxStay !== undefined && first.maxStay > 0 && dates.length > first.maxStay) return { state: "unavailable", reason: "above_maximum_stay" };
  return { state: "free" };
}

/** Hostfully's lead statuses (docs: createlead) as stay/1 words for a request the host answers. */
const REQUEST_STATES: Record<string, "requested" | "confirmed" | "declined"> = {
  NEW: "requested",
  PENDING: "requested",
  PENDING_APPROVED: "requested",
  ON_HOLD: "requested",
  BOOKED: "confirmed",
  DECLINED: "declined",
  CANCELLED: "declined",
  CLOSED: "declined",
  IGNORED: "declined",
  DUPLICATE: "declined",
};

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (c: { agencyUid: string; apiKey: string }) => new PmsClient({ api: cfg.api, fetch: kit.fetch }, { agencyUid: c.agencyUid, apiKey: c.apiKey });

  // ---------- what Hostfully says about an agency ----------

  /** The account and the properties stay/1 can offer: an id it allows, a name, how many guests; the first 50. */
  async function readListing(conn: { agencyUid: string; apiKey: string }): Promise<Listing> {
    const api = client(conn);
    const [account, rooms] = await Promise.all([api.account(), api.rooms()]);
    return {
      account,
      // One currency for a connection: a property priced in another one is left out.
      rooms: rooms.filter((r) => UNIT_ID.test(r.id) && plain(r.name, 120) && r.sleeps >= 1 && (!r.currency || r.currency === account.currency)).slice(0, MAX_UNITS),
    };
  }

  /**
   * Read once a minute for each connection, in this process's memory only. BizPlug asks for up to 20 calendars at
   * the same moment: they all wait for the one reading here instead of each making its own.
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
    return hit && kit.now() - hit.at < LISTING_MS ? hit.value : keep(conn.id, readListing(conn));
  }
  async function roomOf(conn: Connected, unit: string) {
    const { account, room } = await listingOf(conn).then((l) => ({ account: l.account, room: l.rooms.find((r) => r.id === unit) }));
    if (!room) throw new AdapterError("not_found", "No such unit on this connection.");
    return { account, room };
  }

  const labelOf = (l: Listing) => cap(`Hostfully: ${plain(l.account.name, 60) || "account"} (${l.rooms.length} propert${l.rooms.length === 1 ? "y" : "ies"})`, 120);
  /**
   * How a stay can be booked. Hostfully's API has no hold that ends by itself and no payment to record for BizPlug's
   * checkout, so there is no bizplug_checkout (README, "Limits"). Guests book on the business's page, or send a request.
   */
  const methods = (conn: Connected) => [...(conn.bookingUrl ? ["partner_link"] : []), "host_confirms"];

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the agency UID and its API key, checked with Hostfully before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const agencyUid = text("agency_uid");
    const apiKey = text("api_key");
    if (!AGENCY_UID.test(agencyUid)) throw bad("The Hostfully agency UID is required (Agency Settings in Hostfully).");
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Hostfully API key is required.");
    let bookingUrl: string | undefined;
    if (text("booking_url")) {
      const page = publicHttps(text("booking_url"), 500);
      if (!page) throw bad("booking_url must be an https address, without a port, a user name or a password.");
      bookingUrl = page.toString();
    }
    let found: Listing;
    try {
      found = await readListing({ agencyUid, apiKey });
    } catch (e) {
      // Hostfully answers 401, or 403 for an agency the key does not open: either way the pair is not accepted.
      if ((e instanceof AdapterError && e.code === "unauthorized") || (e instanceof Refused && (e.answered === 403 || e.answered === 404))) throw bad("Hostfully does not accept this agency UID and API key.");
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(found.account.currency)) throw bad(`This account's prices are in ${plain(found.account.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!found.rooms.length) throw bad("This Hostfully agency has no active property to offer: each needs a maximum number of guests and the agency's currency.");
    const conn: Connected = { id: kit.tokens.newId(), agencyUid, apiKey, ...(bookingUrl ? { bookingUrl } : {}) };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Hostfully (once a minute), so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, { ok: found.rooms.length > 0, label: labelOf(found), units: found.rooms.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names are plain text. */
  async function units(conn: Connected) {
    const { rooms } = await listingOf(conn);
    return json(200, {
      units: rooms.map((r) => ({
        id: r.id,
        name: plain(r.name, 120),
        max_guests: r.sleeps,
        ...(r.bedrooms !== undefined && r.bedrooms >= 0 ? { bedrooms: r.bedrooms } : {}),
      })),
    });
  }

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only when Hostfully says so, with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const { account, room } = await roomOf(conn, range.unit);
    // Asked one day past the last: whether Hostfully includes its `to` day is not documented, and either way this works.
    const nights = new Map((await client(conn).calendar(room.id, range.from, isoDay(dayNumber(range.to) + 1))).map((n) => [n.date, n]));
    const days = range.dates.map((date) => {
      const n = nights.get(date);
      // A night Hostfully left out, or priced in a way that cannot be passed on exactly, is not open.
      const price = n && !n.unavailable && n.price && n.price.currency === account.currency ? toMinor(n.price.value, account.currency) : null;
      const extra = {
        ...(n?.minStay !== undefined && n.minStay > 1 ? { min_nights: n.minStay } : {}),
        ...(n?.checkIn === false ? { closed_to_arrival: true } : {}),
        ...(n?.checkOut === false ? { closed_to_departure: true } : {}),
      };
      return price !== null && price > 0 ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
    });
    return json(200, { unit: room.id, currency: account.currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: the binding price of one stay, signed. Nothing is written anywhere: what /v1/book needs again is in
   * the offer itself. The price is Hostfully's own quote, never one added up here.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { account, room } = await roomOf(conn, stay.unit);
    // What the contract fixes about an offer (who signs, for which listing, until when, the stay asked) is the kit's.
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: room.id, name: plain(room.name, 120) } };
    const checkout = methods(conn);
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > room.sleeps) return unavailable("too_many_guests");

    const api = client(conn);
    // The quote and the calendar are asked at the same moment: the two reads together stay within BizPlug's wait.
    const asked = api.quote(room.id, stay);
    asked.catch(() => undefined); // its failure is reported where it is awaited, or not at all when the calendar already said no
    const verdict = judge(await api.calendar(room.id, stay.check_in, stay.check_out), stay);
    if (verdict.state === "unavailable") return unavailable(verdict.reason);
    if (verdict.state === "unknown") return json(200, { state: "unknown", reason: verdict.reason });

    const priced = await asked;
    // A total that includes a security deposit, or is in another currency, is not one this adapter can sign.
    if (priced.depositIncluded) return json(200, { state: "unknown", reason: "Hostfully's total includes a security deposit." });
    if (priced.currency !== account.currency) return json(200, { state: "unknown", reason: "Hostfully priced the stay in another currency." });
    // The total, exact, or no quote at all: an amount is never rounded or guessed.
    const total = toMinor(priced.total, account.currency);
    if (total === null || total <= 0) return json(200, { state: "unknown", reason: "Hostfully gave a price that cannot be passed on exactly." });

    let link: string | undefined;
    if (conn.bookingUrl) {
      // The business's own page, with the stay in its address where it has placeholders. The guest gets a link on this
      // adapter's host that forwards there: only this adapter can make one, and it ends with the connection.
      const values: Record<string, string> = { property_id: room.id, check_in: stay.check_in, check_out: stay.check_out, adults: String(stay.adults), children: String(stay.children), guests: String(stay.adults + stay.children) };
      const placeholders = /\{(property_id|check_in|check_out|adults|children|guests)\}/g;
      let target = new URL(conn.bookingUrl).toString();
      if (placeholders.test(decodeURI(target))) target = decodeURI(target).replace(placeholders, (_, k: string) => encodeURIComponent(values[k]));
      const safe = publicHttps(target, 1000);
      if (safe) link = kit.links.mint(conn, safe.toString(), kit.now() + LINK_MS);
    }
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency: account.currency, agent_total: total, minor_unit: true, exact: true },
        booking: { checkout, ...(link ? { direct_booking_url: link } : {}) },
      }),
    });
  }

  // ---------- booking ----------

  /**
   * stay/1 §7.1: a booking link, or a request the host answers. A request is a Hostfully lead with status PENDING
   * (a booking request the property manager accepts or declines). Nothing is paid in the chat.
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
    const { room } = await roomOf(conn, stay.unit);

    // One quote makes one request, however often the call is repeated and on whichever instance. A repeat answers
    // what the first call answered. `add` is true for exactly one caller, and the claim outlives the quote.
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
    // The nights are asked about again first: nothing is made yet, so whatever goes wrong here gives the claim back.
    try {
      const verdict = judge(await api.calendar(room.id, stay.check_in, stay.check_out), stay);
      if (verdict.state === "unavailable") throw new AdapterError("unavailable", "The stay was taken since the quote.");
      if (verdict.state === "unknown") throw new AdapterError("upstream_unavailable", "Hostfully's calendar could not confirm the stay; try again shortly.", 5);
    } catch (e) {
      await kit.store.delete(made).catch(() => undefined);
      throw e;
    }

    let leadId: string;
    try {
      const total = `${fromMinor(quoted.price.agent_total, quoted.price.currency)} ${quoted.price.currency}`;
      leadId = (
        await api.request({
          property: room.id,
          from: stay.check_in,
          to: stay.check_out,
          adults: stay.adults,
          children: stay.children,
          guest,
          note: `Booking request from the BizPlug plug-in. Quoted ${total}, not paid. Accept or decline it in Hostfully.`,
        })
      ).id;
    } catch (e) {
      // Hostfully said no (a refusal, the key, the rate limit): certainly nothing was made, and the claim is given
      // back. After anything else (no answer in time, a 5xx, an answer that cannot be read) a request may exist: the
      // claim is kept for two minutes, so a retry cannot book twice, then the quote may be tried again.
      const nothingMade = e instanceof Refused || e instanceof RateLimited || (e instanceof AdapterError && e.code === "unauthorized");
      await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS)).catch(() => undefined);
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "The stay was taken since the quote.");
      throw e;
    }
    // The booking id: Hostfully's lead UID and the signed total, tagged for this connection and this method.
    const id = kit.refs.mint(conn, method, [leadId, quoted.price.agent_total, quoted.price.currency]);
    const answer = { state: "requested", id };
    // If this write fails the claim stays as it is: the request exists, and nothing books the quote again.
    await setJson(kit.store, made, { method, answer }, MADE_MS).catch(() => console.error(`${cfg.name}: a request was made but could not be recorded`));
    return json(200, answer);
  }

  /** stay/1 §7.2, GET: where the request stands, as Hostfully's lead status says. */
  async function bookingState(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "host_confirms", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    let lead;
    try {
      lead = await client(conn).lead(parts[0]);
    } catch (e) {
      if (e instanceof Refused && (e.answered === 404 || e.answered === 403)) throw new AdapterError("not_found", "No such booking on this connection.");
      throw e;
    }
    const state = REQUEST_STATES[lead.status];
    // A status this adapter does not know says nothing certain about the request.
    if (!state) throw new AdapterError("upstream_unavailable", "Hostfully gave a status this adapter does not know.");
    return json(200, { state, id, ...(state === "confirmed" ? { reservation_id: lead.id } : {}) });
  }

  /** A request in Hostfully is not a hold: there is nothing to confirm or release. */
  const notAHold = async () => {
    throw bad("This is a booking request in Hostfully, not a hold: there is nothing to confirm or release here. The host accepts or declines it in Hostfully.");
  };

  const handle = createStayApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => void listings.delete(conn.id),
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
export const adapter: AdapterModule = { id: "hostfully", create: (env, deps) => createAdapter(env, deps) };
