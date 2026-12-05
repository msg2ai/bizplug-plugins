/**
 * The stay/1 adapter for Beds24 (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token (with Beds24's refresh
 * token, which does not change when it is used), a quote in its signed offer, a booking request in its id. What is
 * remembered is little, and sealed: Beds24's access token for a refresh token (it lives about a day, and each new
 * one costs the account credits), and that a quote already became a booking request, so that one quote makes one.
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
  setJson,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { Beds24Client, RateLimited, Refused, renew, revoke, setup, type Beds24Deps, type Beds24Property, type Beds24Span } from "./beds24.ts";
import { loadConfig } from "./config.ts";

/**
 * A connection: what the business gave when it connected, as Beds24 turned it into lasting access. It is sealed
 * inside the connection token BizPlug holds and kept nowhere else. Keep it small: a token is at most 2,048 characters.
 */
export type Connection = {
  /** Beds24's refresh token, from the invite code the business gave. It does not change when it is used. */
  refreshToken: string;
  /** The room types this connection offers; empty is every room type of the account in `currency`. */
  roomIds: number[];
  /** The one currency of the rooms offered. */
  currency: string;
  /** Whether the invite code allows making bookings (write:bookings or all:bookings): then guests can send a request. */
  requests: boolean;
  /** The business's own booking page, with placeholders. Unset: no booking link is offered. */
  bookingUrl?: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** That a quote became a booking request is remembered this long: far past the quote's own ten minutes. */
const MADE_MS = 24 * 3600_000;
/** After a request Beds24 may or may not have made, the same quote may be tried again after this long. */
const RETRY_MS = 2 * 60_000;
/**
 * The account's rooms are read again once they are this old. Beds24 counts credits per account (100 in five
 * minutes by default) and asks integrations to cache (its guide: "OTAs: How to connect"), so not every minute.
 */
const LISTING_MS = 5 * 60_000;
/** An access token is renewed this long before Beds24 says it ends. */
const EARLY_MS = 5 * 60_000;
const MAX_REMEMBERED = 2_000;

/** A room type as this adapter offers it: Beds24's room, with its property's currency and hours. */
export type Room = { id: number; propertyId: number; name: string; maxPeople: number; currency: string; checkIn?: string; checkOut?: string };
type Listing = { rooms: Room[]; properties: number };

/** Beds24's words for a day that cannot be had (the calendar's `override`). */
const BLOCKED = new Set(["blackout"]);
const NO_ARRIVAL = new Set(["noCheckIn", "noCheckInOrCheckOut"]);
const NO_DEPARTURE = new Set(["noCheckOut", "noCheckInOrCheckOut"]);
const PLACEHOLDER = /\{(unit|room_id|property_id|check_in|check_out|adults|children|guests)\}/g;

const someOf = (xs: (string | number)[]) => (xs.length > 5 ? `${xs.slice(0, 5).join(", ")} and ${xs.length - 5} more` : xs.join(", "));

/** The business's booking page for one stay: its placeholders filled in. A page without placeholders is used as is. */
export function bookingPage(template: string, s: { room: { id: number; propertyId: number }; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = {
    unit: String(s.room.id),
    room_id: String(s.room.id),
    property_id: String(s.room.propertyId),
    check_in: s.check_in,
    check_out: s.check_out,
    adults: String(s.adults),
    children: String(s.children),
    guests: String(s.adults + s.children),
  };
  return template.replace(PLACEHOLDER, (_, k: string) => encodeURIComponent(values[k]));
}

/** The host of a saved booking page, or null when it is not https or its host is not written out. */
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

/** Each day from `from` to `to` (both included) as Beds24's calendar says it: the span it falls in. [?] `to` included */
export function daysOf(spans: Beds24Span[], from: string, to: string): Map<string, Beds24Span> {
  const out = new Map<string, Beds24Span>();
  for (const s of spans) {
    const a = Math.max(dayNumber(s.from), dayNumber(from));
    const b = Math.min(dayNumber(s.to), dayNumber(to));
    if (Number.isNaN(a) || Number.isNaN(b)) continue;
    for (let d = a; d <= b; d++) out.set(isoDay(d), s);
  }
  return out;
}

const open = (s: Beds24Span | undefined) => Boolean(s) && Number.isInteger(s!.numAvail) && (s!.numAvail as number) >= 1 && !BLOCKED.has(String(s!.override ?? ""));
const minStay = (s: Beds24Span | undefined) => (s && Number.isInteger(s.minStay) && (s.minStay as number) > 1 ? (s.minStay as number) : null);

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const api: Beds24Deps = { api: cfg.api, fetch: kit.fetch };

  // ---------- Beds24's access tokens ----------

  /**
   * One access token per refresh token, kept sealed in the store under a name made from the refresh token (a copy of
   * the store says nothing about it) and in this process. It is renewed a little before it ends, or once when Beds24
   * refuses it, with one request however many calls wait. Without a durable store a restart only means one renewal.
   */
  type Access = { token: string; expiresAt: number };
  const held = new Map<string, Access>();
  const renewing = new Map<string, Promise<Access>>();
  const tokenKey = (name: string) => `token:${name}`;
  const usable = (a: Access | null | undefined, refused?: string): a is Access => Boolean(a) && a!.token !== refused && a!.expiresAt - EARLY_MS > kit.now();
  function hold(name: string, a: Access) {
    held.delete(name);
    if (held.size >= MAX_REMEMBERED) held.delete(held.keys().next().value!);
    held.set(name, a);
    return a;
  }
  async function keep(name: string, token: string, expiresIn: number) {
    const a = hold(name, { token, expiresAt: kit.now() + expiresIn * 1000 });
    // The next call renews again if this write is lost: no harm but a few credits.
    await kit.secrets.set(tokenKey(name), JSON.stringify(a), Math.max(1_000, expiresIn * 1000)).catch(() => console.error(`${cfg.name}: an access token could not be written to the store`));
    return a;
  }
  async function access(conn: Connected, refused?: string): Promise<string> {
    const name = kit.secrets.name(conn.refreshToken);
    const mine = held.get(name);
    if (usable(mine, refused)) return mine.token;
    const key = `${name}|${refused ?? ""}`;
    let running = renewing.get(key);
    if (!running) {
      running = (async () => {
        const text = await kit.secrets.get(tokenKey(name)).catch(() => null);
        let kept: Access | null = null;
        try {
          kept = text ? (JSON.parse(text) as Access) : null;
        } catch {
          kept = null;
        }
        if (usable(kept, refused) && typeof kept.token === "string") return hold(name, kept);
        // Not for a connection that was disconnected a moment ago.
        if (await kit.revoked(conn.id, { fresh: true })) throw new AdapterError("unauthorized", "This connection was removed.");
        const t = await renew(api, conn.refreshToken);
        if (!t) throw new AdapterError("unauthorized", "Beds24 no longer takes this connection's refresh token (unused for 30 days, or deleted in Beds24); connect again with a new invite code.");
        return keep(name, t.token, t.expiresIn);
      })().finally(() => renewing.delete(key));
      renewing.set(key, running);
    }
    return (await running).token;
  }
  const client = (conn: Connected) => new Beds24Client(api, (refused) => access(conn, refused));

  // ---------- what Beds24 says about an account ----------

  /** The rooms a connection offers, from the account's properties. */
  function roomsOf(properties: Beds24Property[], roomIds: number[], currency: string | null): Room[] {
    const all = properties.flatMap((p) =>
      p.rooms.map((r) => ({
        id: r.id,
        propertyId: p.id,
        // With several properties a room's name says which one it is in.
        name: plain(properties.length > 1 && p.name ? `${p.name}: ${r.name}` : r.name, 120),
        maxPeople: r.maxPeople,
        currency: p.currency,
        ...(p.checkInStart ? { checkIn: p.checkInStart } : {}),
        ...(p.checkOutEnd ? { checkOut: p.checkOutEnd } : {}),
      })),
    );
    return all.filter((r) => r.name && (roomIds.length ? roomIds.includes(r.id) : true) && (currency === null || r.currency === currency));
  }

  async function readListing(conn: Connected): Promise<Listing> {
    const properties = await client(conn).properties();
    return { rooms: roomsOf(properties, conn.roomIds, conn.currency).slice(0, MAX_UNITS), properties: properties.length };
  }

  /**
   * Read once in five minutes for each connection, in this process's memory only. BizPlug asks for up to 20
   * calendars at the same moment: they all wait for the one reading here instead of each making its own.
   */
  const listings = new Map<string, { at: number; value: Promise<Listing> }>();
  function remember(id: string, value: Promise<Listing>) {
    listings.delete(id);
    if (listings.size >= MAX_REMEMBERED) listings.delete(listings.keys().next().value!);
    listings.set(id, { at: kit.now(), value });
    // A reading that failed is not kept: the next call asks again.
    value.catch(() => listings.get(id)?.value === value && listings.delete(id));
    return value;
  }
  function listingOf(conn: Connected): Promise<Listing> {
    const hit = listings.get(conn.id);
    return hit && kit.now() - hit.at < LISTING_MS ? hit.value : remember(conn.id, readListing(conn));
  }
  async function roomOf(conn: Connected, unit: string): Promise<Room> {
    const { rooms } = await listingOf(conn);
    const room = rooms.find((r) => String(r.id) === unit);
    if (!room) throw new AdapterError("not_found", "No such unit on this connection.");
    return room;
  }

  const labelOf = (rooms: Room[], currency: string) => cap(`Beds24: ${rooms.length} room type${rooms.length === 1 ? "" : "s"} in ${currency}`, 120);
  /** How a stay can be paid, for this connection. Beds24 has no hold that ends by itself: no bizplug_checkout. */
  const methods = (conn: Connected) => [...(conn.bookingUrl ? ["partner_link"] : []), ...(conn.requests ? ["host_confirms"] : [])];

  // ---------- connecting ----------

  /**
   * stay/1 §10, `fields`: an invite code, exchanged once for a refresh token, and checked: what it may do, which
   * rooms it opens, in which currency. A code that is exchanged and then refused here is ended at Beds24 again.
   */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const code = typeof f.invite_code === "string" ? f.invite_code.trim() : "";
    // Printable characters only: the code goes into a request header.
    if (!code || code.length > 1000 || /[^\x21-\x7e]/.test(code)) throw bad("A Beds24 invite code is required.");
    const ids = typeof f.room_ids === "string" ? [...new Set(f.room_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (ids.some((x) => !/^[1-9]\d{0,11}$/.test(x)) || ids.length > MAX_UNITS) throw bad(`room_ids must be up to ${MAX_UNITS} Beds24 room ids (numbers), separated by commas.`);
    const roomIds = ids.map(Number);
    let bookingUrl: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      bookingUrl = f.booking_url.trim();
      const saved = bookingHost(bookingUrl);
      if (bookingUrl.length > 1000 || !saved) throw bad("booking_url must be an https address whose host is written out, without placeholders.");
      let sample: URL;
      try {
        sample = new URL(bookingPage(bookingUrl, { room: { id: 1, propertyId: 1 }, check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
      } catch {
        throw bad("booking_url must be a web address.");
      }
      if (sample.protocol !== "https:" || sample.username || sample.password || sample.port || sample.hostname !== saved) throw bad("booking_url must be an https address without a port, a user name or a password.");
    }

    const got = await setup(api, code);
    if (!got) throw bad("Beds24 does not take this invite code. An invite code works once and for 24 hours: make a new one in Beds24 under Settings > Marketplace > API.");
    const name = kit.secrets.name(got.refreshToken);
    await keep(name, got.token, got.expiresIn);
    const probe: Connected = { id: kit.tokens.newId(), refreshToken: got.refreshToken, roomIds, currency: "", requests: false, ...(bookingUrl ? { bookingUrl } : {}) };
    try {
      const c = client(probe);
      const scopes = await c.scopes();
      const may = (what: string, ...how: string[]) => how.some((h) => scopes.includes(`${h}:${what}`));
      if (!may("properties", "read", "all") || !may("inventory", "read", "all"))
        throw bad("This invite code does not allow reading properties and inventory. Make one in Beds24 with at least read:properties and read:inventory (README: Connect a business).");
      const properties = await c.properties();
      const all = roomsOf(properties, roomIds, null);
      const missing = roomIds.filter((x) => !all.some((r) => r.id === x));
      if (missing.length) throw bad(`This invite code opens no room ${someOf(missing)} with a name and a number of guests.`);
      const good = all.filter((r) => priceable(r.currency));
      const noMoney = roomIds.filter((x) => !good.some((r) => r.id === x));
      if (noMoney.length) throw bad(`These rooms are in a property with no currency in Beds24, or one whose amounts this adapter cannot pass on safely (see its README): ${someOf(noMoney)}.`);
      if (!good.length)
        throw bad(all.length ? "None of this account's rooms is in a currency whose amounts this adapter can pass on safely (see its README)." : "This Beds24 account has no room type with a name and a number of guests.");
      const currencies = [...new Set(good.map((r) => r.currency))].sort();
      if (currencies.length > 1) throw bad(`These rooms are in more than one currency (${someOf(currencies)}). A BizPlug plug-in takes one: give the room ids of the rooms in one currency.`);
      // Requests need write:bookings; their state is read with read:bookings (Beds24's scopes, its guide: Scopes).
      const requests = may("bookings", "write", "all");
      const conn: Connected = { ...probe, currency: currencies[0], requests };
      const offered = good.slice(0, MAX_UNITS);
      remember(conn.id, Promise.resolve({ rooms: offered, properties: properties.length }));
      return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(offered, conn.currency) });
    } catch (e) {
      // The refresh token is of no use to anyone now: it is ended at Beds24, and its access token forgotten.
      await revoke(api, got.refreshToken);
      held.delete(name);
      await kit.store.delete(tokenKey(name)).catch(() => undefined);
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Beds24 refused the access this invite code gave.");
      if (e instanceof Refused && e.answered === 403) throw bad("Beds24 refused a call this adapter needs: the invite code lacks a scope (README: Connect a business).");
      throw e;
    }
  }

  /** After DELETE /v1/connect: the refresh token is ended at Beds24 too, and what was read for it forgotten. */
  async function disconnected(conn: Connected) {
    listings.delete(conn.id);
    const name = kit.secrets.name(conn.refreshToken);
    held.delete(name);
    await kit.store.delete(tokenKey(name)).catch(() => undefined);
    await revoke(api, conn.refreshToken);
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks Beds24, so access that stopped working shows here (401). */
  async function status(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, { ok: found.rooms.length > 0, label: labelOf(found.rooms, conn.currency), units: found.rooms.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. One unit per Beds24 room type. */
  async function units(conn: Connected) {
    const { rooms } = await listingOf(conn);
    return json(200, { units: rooms.map((r) => ({ id: String(r.id), name: r.name, max_guests: r.maxPeople })) });
  }

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only with a free unit and a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const room = await roomOf(conn, range.unit);
    const days = daysOf(await client(conn).calendar(room.id, range.from, range.to), range.from, range.to);
    return json(200, {
      unit: String(room.id),
      currency: room.currency,
      minor_unit: true,
      days: range.dates.map((date) => {
        const s = days.get(date);
        // price1 is the room's first daily price. [?] Which of Beds24's 16 prices a guest pays depends on its offers.
        const price = open(s) ? toMinor(s!.price1, room.currency) : null;
        const extra = {
          ...(minStay(s) ? { min_nights: minStay(s)! } : {}),
          ...(NO_ARRIVAL.has(String(s?.override ?? "")) ? { closed_to_arrival: true } : {}),
          ...(NO_DEPARTURE.has(String(s?.override ?? "")) ? { closed_to_departure: true } : {}),
        };
        return price !== null && price > 0 ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
      }),
    });
  }

  /**
   * stay/1 §6: Beds24's own price of one stay, signed. The calendar says first whether the stay may be had at all
   * (a free unit every night, the minimum stay, arrival and departure allowed); then Beds24's offers price it.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const room = await roomOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: String(room.id), name: room.name } };
    const checkout = methods(conn);
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > room.maxPeople) return unavailable("too_many_guests");

    const pms = client(conn);
    const days = daysOf(await pms.calendar(room.id, stay.check_in, stay.check_out), stay.check_in, stay.check_out);
    const nights: string[] = [];
    for (let d = dayNumber(stay.check_in); d < dayNumber(stay.check_out); d++) nights.push(isoDay(d));
    if (nights.some((n) => !open(days.get(n)))) return unavailable("dates_unavailable");
    const first = days.get(stay.check_in);
    if ((minStay(first) ?? 1) > nights.length) return unavailable("below_minimum_stay");
    if (NO_ARRIVAL.has(String(first?.override ?? ""))) return unavailable("closed_to_arrival");
    if (NO_DEPARTURE.has(String(days.get(stay.check_out)?.override ?? ""))) return unavailable("closed_to_departure");

    // Offer 1 is the room's standard offer; another is taken only when it is the one Beds24 has for these dates. [?]
    const offers = (await pms.offers(room.id, stay)).filter((o) => o.unitsAvailable >= 1);
    const offer = offers.find((o) => o.offerId === 1) ?? (offers.length === 1 ? offers[0] : undefined);
    if (!offers.length) return unavailable("dates_unavailable");
    if (!offer) return json(200, { state: "unknown", reason: "Beds24 has several offers for this stay and none is the standard one." });
    const total = toMinor(offer.price, room.currency);
    if (total === null || total <= 0) return json(200, { state: "unknown", reason: "Beds24 gave a price that cannot be passed on exactly." });

    let link: string | undefined;
    if (conn.bookingUrl) {
      const saved = bookingHost(conn.bookingUrl);
      try {
        const target = new URL(bookingPage(conn.bookingUrl, { room, ...stay }));
        if (saved && target.protocol === "https:" && !target.username && !target.password && !target.port && target.hostname === saved) link = kit.links.mint(conn, target.toString(), kit.now() + LINK_MS);
      } catch {
        link = undefined;
      }
    }
    const allowed = checkout.filter((m) => m !== "partner_link" || link);
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        // Beds24 gives the stay's price and nothing of what it is made of: no breakdown is invented here.
        price: { currency: room.currency, agent_total: total, minor_unit: true, exact: true },
        ...(room.checkIn && room.checkOut ? { rules: { check_in_time: room.checkIn, check_out_time: room.checkOut } } : {}),
        booking: { checkout: allowed, ...(link ? { direct_booking_url: link } : {}) },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: a booking link, or a booking request the host confirms or cancels in Beds24. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { offer, key } = kit.offers.read(conn, body.offer);
    const quoted = offer as { price: { agent_total: number; currency: string }; booking: { checkout: string[]; direct_booking_url?: string } };
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    const method = body.method;
    if (typeof method !== "string" || !quoted.booking.checkout.includes(method)) throw bad("This quote does not allow that method.");
    const expired = kit.offers.validUntil(offer) <= kit.now();
    if (method === "partner_link") {
      if (expired || !quoted.booking.direct_booking_url) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: quoted.booking.direct_booking_url });
    }
    const guest = kit.read.guest(body);

    // One quote makes one request, however often the call is repeated and on whichever instance.
    const made = `made:${key}`;
    const answered = async () => {
      const before = await getJson<{ answer: Record<string, unknown> }>(kit.store, made);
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

    const room = await roomOf(conn, stay.unit).catch(async (e) => {
      await kit.store.delete(made).catch(() => undefined);
      throw e;
    });
    const split = guest.name.trim().lastIndexOf(" ");
    let bookingId: number;
    try {
      bookingId = await client(conn).request({
        roomId: room.id,
        arrival: stay.check_in,
        departure: stay.check_out,
        numAdult: stay.adults,
        numChild: stay.children,
        firstName: split > 0 ? guest.name.slice(0, split).trim() : "",
        lastName: split > 0 ? guest.name.slice(split + 1).trim() : guest.name.trim(),
        email: guest.email,
        ...(guest.phone ? { phone: guest.phone } : {}),
        // Beds24 does not price a booking made by API (its guide: FAQ): the total it quoted is written on it.
        price: fromMinor(quoted.price.agent_total, quoted.price.currency),
        notes: `Booking request from a BizPlug plug-in. Quoted ${fromMinor(quoted.price.agent_total, quoted.price.currency)} ${quoted.price.currency}. Nothing was paid: confirm or cancel it in Beds24.`,
      });
    } catch (e) {
      // Beds24 said no: certainly nothing was made, and the claim is given back. After anything else a booking may
      // exist: the claim is kept for two minutes, so a retry cannot book twice, then the quote may be tried again.
      const nothingMade = e instanceof Refused || e instanceof RateLimited || (e instanceof AdapterError && e.code === "unauthorized");
      await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS)).catch(() => undefined);
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "The stay was taken since the quote.");
      throw e;
    }
    const id = kit.refs.mint(conn, "host_confirms", [String(bookingId)]);
    const answer = { state: "requested", id };
    await setJson(kit.store, made, { answer }, MADE_MS).catch(() => console.error(`${cfg.name}: a booking request was made but could not be recorded`));
    return json(200, answer);
  }

  /** The Beds24 booking a request id names. Only an id this adapter made for this connection opens. */
  function bookingOf(conn: Connected, id: string): number {
    const parts = kit.refs.open(conn, "host_confirms", id);
    const n = parts ? Number(parts[0]) : NaN;
    if (!Number.isSafeInteger(n) || n <= 0) throw new AdapterError("not_found", "No such booking request on this connection.");
    return n;
  }

  /** stay/1 §7.2, GET: what the host did with the request, as Beds24 says it. Needs read:bookings. */
  async function bookingState(conn: Connected, id: string) {
    const b = await client(conn)
      .booking(bookingOf(conn, id))
      .catch((e) => Promise.reject(e instanceof Refused && e.answered === 403 ? new AdapterError("upstream_unavailable", "This invite code does not allow reading bookings (read:bookings).") : e));
    if (!b) throw new AdapterError("not_found", "Beds24 has no such booking.");
    if (b.status === "confirmed") return json(200, { state: "confirmed", id, reservation_id: String(b.id) });
    return json(200, { state: b.status === "cancelled" || b.status === "black" ? "declined" : "requested", id });
  }

  /** A request waits for the host in Beds24: there is nothing to confirm or release here. */
  const notAHold = async (conn: Connected, id: string): Promise<Response> => {
    bookingOf(conn, id);
    throw bad("This is a booking request in Beds24, not a hold: there is nothing to confirm or release here. The host confirms or cancels it in Beds24.");
  };

  const handle = createStayApp<Connection>(kit, {
    connect,
    disconnected,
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
export const adapter: AdapterModule = { id: "beds24", create: (env, deps) => createAdapter(env, deps) };
