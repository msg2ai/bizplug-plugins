/**
 * The `rental/1` contract (DRAFT, contracts/rental-1.md): time-range rentals. A business hires out resources (a desk,
 * a meeting room, a day pass, a car of a class, a bike, a court, a venue) for a half-open range of time [start, end),
 * priced by the hour, the day or the week. What BizPlug asks is read and checked here the same way for every adapter,
 * and `createRentalApp` serves the contract's routes around the adapter's own functions (app.ts `createContractApp`):
 * BizPlug's signature on every call, the sealed connection token, signed offers, the error format, the deadlines.
 *
 * Everything here is new and stands beside stay/1, order/1 and table/1: nothing they use is changed.
 *
 *   readRange             a [start, end) range of UTC date-times, checked (whole minutes, end after start, limits)
 *   readRentalAvailability GET /v1/availability's query
 *   readRentalRequest     POST /v1/quote's and POST /v1/book's rental: resource, range, quantity, extras, locations
 *   overlaps, freeWindows half-open range arithmetic: back-to-back rentals do not overlap
 *   billableUnits, cheapestRate  how many hours, days or weeks a range is billed as, and the cheapest single rate
 *   localDateTime, zonedTime, validTimeZone  wall-clock time in a location's IANA zone, with nothing but Intl
 *   rentalOffers          signed `rental_offer`s (the same rules as order/1 §6.1: at most 15 minutes, the adapter's key)
 *   createRentalApp       the routes
 *
 * BizPlug does not call rental/1 yet: this is the reference the first adapters are built against.
 */
import { AdapterError, bad } from "./errors.ts";
import { createContractApp, within, type Handler } from "./app.ts";
import { contractOffers, type OfferKind } from "./offers.ts";
import { dateTime, MENU_ID } from "./order.ts";
import { isoSeconds } from "./stay.ts";
import type { Conn, Kit } from "./kit.ts";

/** A location, resource or extra id: what the catalogue answers and a quote sends back. */
export const RESOURCE_ID = MENU_ID;
/** The spans a rental/1 listing may declare, and the units a rate is given in. */
export const RENTAL_SPANS = ["hours", "days"] as const;
export const RATE_UNITS = ["hour", "day", "week"] as const;
export type RateUnit = (typeof RATE_UNITS)[number];
export const UNIT_MS: Record<RateUnit, number> = { hour: 3_600_000, day: 86_400_000, week: 7 * 86_400_000 };
/** The methods of rental/1 §7. */
export const RENTAL_METHODS = ["host_confirms", "instant", "partner_link"] as const;
export type RentalMethod = (typeof RENTAL_METHODS)[number];
/** A rental is at most this long. */
export const MAX_RENTAL_DAYS = 92;
/** An availability question covers at most this long. */
export const MAX_WINDOW_DAYS = 31;
/** A rental may start at most this far ahead. */
export const MAX_RENTAL_AHEAD_DAYS = 400;
/** At most this many of one resource in one rental (desks for a team, bikes for a group). */
export const MAX_RENTAL_QUANTITY = 50;
export const MAX_EXTRAS = 20;
/** A start a little in the past (a slow chat) is still "now". */
const PAST_SLACK_MS = 5 * 60_000;
const DAY = 86_400_000;

export type Range = { start: string; end: string; startMs: number; endMs: number; minutes: number };

/** One stay of time as rental/1 writes it: UTC to the minute, end after start. Throws a 400 that names the field. */
export function readRange(start: unknown, end: unknown, o: { now: number; maxDays: number; field?: [string, string]; future?: boolean }): Range {
  const [fs, fe] = o.field ?? ["start", "end"];
  const s = dateTime(start);
  const e = dateTime(end);
  if (Number.isNaN(s)) throw bad(`${fs} must be a UTC date-time (2027-03-12T09:00:00Z).`);
  if (Number.isNaN(e)) throw bad(`${fe} must be a UTC date-time (2027-03-12T17:00:00Z).`);
  if (s % 60_000 || e % 60_000) throw bad(`${fs} and ${fe} must be whole minutes.`);
  if (e <= s) throw bad(`${fe} must be after ${fs}.`);
  if (e - s > o.maxDays * DAY) throw bad(`${fs} to ${fe} is more than ${o.maxDays} days.`);
  if (o.future !== false && e <= o.now - PAST_SLACK_MS) throw bad(`${fe} has passed.`);
  if (s > o.now + MAX_RENTAL_AHEAD_DAYS * DAY) throw bad(`${fs} is more than ${MAX_RENTAL_AHEAD_DAYS} days ahead.`);
  return { start: isoSeconds(s), end: isoSeconds(e), startMs: s, endMs: e, minutes: (e - s) / 60_000 };
}

const optionalId = (v: unknown, field: string, from: string): string | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !RESOURCE_ID.test(v)) throw bad(`${field} must be an id from ${from}.`);
  return v;
};

const quantity = (v: unknown, field = "quantity"): number => {
  if (v === undefined || v === null) return 1;
  const n = typeof v === "string" && /^\d{1,3}$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_RENTAL_QUANTITY) throw bad(`${field} must be a whole number from 1 to ${MAX_RENTAL_QUANTITY}.`);
  return n as number;
};

/** GET /v1/availability's question, as read. */
export type AvailabilityQuery = { start: string; end: string; startMs: number; endMs: number; resource?: string; location?: string; quantity: number };

/**
 * GET /v1/availability?start=...&end=...[&resource=<id>][&location=<id>][&quantity=N]: a window of at most 31 days
 * that has not ended, about one resource or about every resource (of one location).
 */
export function readRentalAvailability(url: URL, now: number = Date.now()): AvailabilityQuery {
  const q = url.searchParams;
  const r = readRange(q.get("start"), q.get("end"), { now, maxDays: MAX_WINDOW_DAYS });
  const resource = optionalId(q.get("resource"), "resource", "/v1/resources");
  const location = optionalId(q.get("location"), "location", "/v1/locations");
  return { start: r.start, end: r.end, startMs: r.startMs, endMs: r.endMs, ...(resource ? { resource } : {}), ...(location ? { location } : {}), quantity: quantity(q.get("quantity") ?? undefined) };
}

/** What POST /v1/quote asks about, normalised (extras sorted by id): the `request` a rental offer signs. */
export type RentalRequest = {
  resource: string;
  start: string;
  end: string;
  quantity: number;
  extras: { id: string; quantity: number }[];
  /** Where the rental starts (a branch, a building) when the business has more than one. */
  location?: string;
  /** Where it ends, when it may end elsewhere (one-way car rental). */
  return_location?: string;
};

/**
 * The rental of POST /v1/quote (and repeated in POST /v1/book): a resource id, a [start, end) range that has not
 * started more than five minutes ago, at most 92 days long and at most 400 days ahead, a quantity from 1 to 50,
 * up to 20 extras each named once, and optional pickup and return locations.
 */
export function readRentalRequest(body: Record<string, unknown>, now: number = Date.now()): RentalRequest & { startMs: number; endMs: number; minutes: number } {
  const resource = optionalId(body.resource, "resource", "/v1/resources");
  if (!resource) throw bad("resource is required: an id from /v1/resources.");
  const r = readRange(body.start, body.end, { now, maxDays: MAX_RENTAL_DAYS });
  if (r.startMs < now - PAST_SLACK_MS) throw bad("start has passed.");
  const raw = body.extras === undefined || body.extras === null ? [] : body.extras;
  if (!Array.isArray(raw) || raw.length > MAX_EXTRAS) throw bad(`extras must be a list of at most ${MAX_EXTRAS}.`);
  const extras = raw.map((x, i) => {
    const e = x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
    if (!e) throw bad(`extras[${i}] must be an object.`);
    const id = optionalId(e.id, `extras[${i}].id`, "/v1/resources");
    if (!id) throw bad(`extras[${i}].id is required.`);
    return { id, quantity: quantity(e.quantity, `extras[${i}].quantity`) };
  });
  if (new Set(extras.map((e) => e.id)).size !== extras.length) throw bad("extras names an extra twice.");
  extras.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const location = optionalId(body.location, "location", "/v1/locations");
  const returnLocation = optionalId(body.return_location, "return_location", "/v1/locations");
  return {
    resource,
    start: r.start,
    end: r.end,
    quantity: quantity(body.quantity),
    extras,
    ...(location ? { location } : {}),
    ...(returnLocation ? { return_location: returnLocation } : {}),
    startMs: r.startMs,
    endMs: r.endMs,
    minutes: r.minutes,
  };
}

/** The part of a read rental an offer signs: what BizPlug sends again at POST /v1/book. */
export const rentalRequest = ({ startMs: _s, endMs: _e, minutes: _m, ...r }: ReturnType<typeof readRentalRequest>): RentalRequest => r;

/** Half-open ranges [a0, a1) and [b0, b1) share time: a rental ending at 12:00 and one starting at 12:00 do not. */
export const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && b0 < a1;

/**
 * The free windows of [from, to) around `busy` ranges (each [start, end), in any order, overlapping or not), each
 * at least `minMs` long. In ms.
 */
export function freeWindows(from: number, to: number, busy: [number, number][], minMs = 1): [number, number][] {
  const out: [number, number][] = [];
  let at = from;
  for (const [s, e] of [...busy].filter(([s, e]) => overlaps(s, e, from, to)).sort((x, y) => x[0] - y[0])) {
    if (s > at && s - at >= minMs) out.push([at, Math.min(s, to)]);
    at = Math.max(at, e);
    if (at >= to) break;
  }
  if (to > at && to - at >= minMs) out.push([at, to]);
  return out;
}

/** How many of `unit` a range is billed as: every started unit counts (25 hours are 2 days). */
export const billableUnits = (ms: number, unit: RateUnit) => Math.max(1, Math.ceil(ms / UNIT_MS[unit]));

export type Rate = { unit: RateUnit; price: number };

/**
 * The cheapest single rate for a range: for each rate, its price times the units the range is billed as. Null when
 * there is no rate. An adapter whose booking system prices a range itself uses that price instead; this is for a
 * system that gives only rates.
 */
export function cheapestRate(rates: Rate[], ms: number): { unit: RateUnit; units: number; unit_price: number; total: number } | null {
  let best: { unit: RateUnit; units: number; unit_price: number; total: number } | null = null;
  for (const r of rates) {
    if (!(RATE_UNITS as readonly string[]).includes(r.unit) || !Number.isSafeInteger(r.price) || r.price < 0) continue;
    const units = billableUnits(ms, r.unit);
    const total = units * r.price;
    if (!best || total < best.total) best = { unit: r.unit, units, unit_price: r.price, total };
  }
  return best;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function zoned(ms: number, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, seconds: Number(p.second), minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** True for an IANA time zone this runtime knows (Europe/Amsterdam, UTC). */
export function validTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$|^UTC$/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** An instant as a location reads it: `2027-03-12T09:30` in its time zone. */
export const localDateTime = (ms: number, timeZone: string) => {
  const p = zoned(ms, timeZone);
  return `${p.date}T${p.time}`;
};

/**
 * The instant of a local wall-clock time (`2027-03-12T09:30`, or a date and minutes since midnight) in `timeZone`.
 * In a daylight-saving gap the time an hour later; in the repeated hour, the first.
 */
export function zonedTime(local: string, timeZone: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!m) return NaN;
  const wall = Date.parse(`${m[1]}T00:00:00Z`) + (Number(m[2]) * 60 + Number(m[3])) * 60_000 + Number(m[4] ?? 0) * 1000;
  if (Number.isNaN(wall)) return NaN;
  let guess = wall;
  // Two passes find the offset at that moment, also across a change of offset.
  for (let i = 0; i < 2; i++) {
    const p = zoned(guess, timeZone);
    guess += wall - (Date.parse(`${p.date}T00:00:00Z`) + p.minutes * 60_000 + p.seconds * 1000);
  }
  return guess;
}

/** The kind of signed offer rental/1 makes (rental/1 §6.1). */
export type SignedRentalOffer = { kind: "signed_rental_offer"; protocol_version: "0.1"; offer: Record<string, unknown>; signature: { jws: string } };

/**
 * Signed `rental_offer`s, by the rules of every contract after stay/1 (offers.ts): the adapter's key, at most 15
 * minutes, `canonical_domain` the base_url's host, `node_id` the listing, an `offer_id` sealing the connection and what
 * the adapter keeps. `same` compares the rental BizPlug sends at /v1/book with the one signed.
 */
export function rentalOffers<T extends object>(kit: Kit<T>) {
  // offers.ts knows order/1 and table/1 by name; a rental offer is the same machinery under its own kind.
  const base = contractOffers(kit, "rental_offer" as unknown as OfferKind);
  return {
    draft: (conn: Conn<T>, request: RentalRequest, options: { keep?: unknown; validMs?: number } = {}): Record<string, unknown> => ({ ...base.draft(conn, request, options), contract: "rental/1" }),
    sign: (offer: Record<string, unknown>) => base.sign(offer) as unknown as SignedRentalOffer,
    read: base.read,
    expired: base.expired,
    same: (offer: Record<string, unknown>, request: RentalRequest) => base.same(offer, request as unknown as Record<string, unknown>),
  };
}

export function readRentalMethod(body: Record<string, unknown>, allowed: readonly string[]): RentalMethod {
  const m = body.method;
  if (typeof m !== "string" || !(RENTAL_METHODS as readonly string[]).includes(m)) throw bad(`method must be one of ${RENTAL_METHODS.join(", ")}.`);
  if (!allowed.includes(m)) throw bad(`This adapter does not take rentals by ${m}.`);
  return m as RentalMethod;
}

/** A booking id this adapter did not make for this connection. */
export const unknownRental = () => new AdapterError("not_found", "No such booking on this connection.");

export type RentalAdapter<T extends object> = {
  /** As in stay/1 §10. */
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/locations: where rentals start and end, each with its time zone, currency and hours. */
  locations: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/resources: what can be rented, its rates, deposit and extras. */
  resources: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** GET /v1/availability: what is free in a [start, end) window. */
  availability: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/quote: a signed price for one rental. */
  quote: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/book: books a signed quote. */
  book: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/book/{id}. */
  bookingState: (conn: Conn<T>, id: string) => Promise<Response>;
  /** DELETE /v1/book/{id}: the customer cancels. */
  cancel: (conn: Conn<T>, id: string) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  mayForward?: (target: URL) => boolean;
  deadlines?: { read: number; write: number };
};

export function createRentalApp<T extends object>(kit: Kit<T>, adapter: RentalAdapter<T>): Handler {
  return createContractApp<T>(kit, {
    contract: "rental/1",
    // Every rental/1 call is signed (§2), also where REQUIRE_SIGNED_READS lets other contracts' reads through.
    signed: ["/v1/"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    mayForward: adapter.mayForward,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/locations" && m === "GET") return within(d.read, adapter.locations(conn));
      if (path === "/v1/resources" && m === "GET") return within(d.read, adapter.resources(conn, url));
      if (path === "/v1/availability" && m === "GET") return within(d.read, adapter.availability(conn, url));
      if (path === "/v1/quote" && m === "POST") return within(d.read, adapter.quote(conn, body));
      if (path === "/v1/book" && m === "POST") return within(d.write, adapter.book(conn, body));
      const one = /^\/v1\/book\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      if (one && m === "GET") return within(d.read, adapter.bookingState(conn, one[1]));
      if (one && m === "DELETE") return within(d.write, adapter.cancel(conn, one[1]));
      return null;
    },
  });
}
