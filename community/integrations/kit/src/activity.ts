/**
 * The `activity/1` contract (DRAFT, contracts/activity-1.md): products sold for a date and often a start time, per
 * person or ticket type, with limited places (tours, excursions, museum and theme-park tickets, shows, events). What
 * BizPlug asks is read and checked here the same way for every adapter; `createActivityApp` serves the contract's
 * routes around the adapter's own functions, with everything the other contracts get from the kit (token, signature,
 * offers, store, refs, links: app.ts `createContractApp`). `activityOffers` signs its offers as order/1 and table/1
 * sign theirs (offers.ts), and `placeOnce` (once.ts) makes one offer one booking.
 *
 * Local time helpers are here too: a business's start times are wall-clock times where it is, and the contract
 * writes UTC.
 *
 * BizPlug does not call activity/1 yet: this is the reference the first adapters are built against.
 */
import { bad } from "./errors.ts";
import { createContractApp, within, type Handler } from "./app.ts";
import { contractOffers, type OfferKind, type SignedContractOffer } from "./offers.ts";
import { dateTime } from "./order.ts";
import { DAY_MS, dayNumber, isoDay, isoSeconds } from "./stay.ts";
import type { Conn, Kit } from "./kit.ts";

/** A product, ticket category, extra or start-time id: what /v1/products and /v1/availability answer and a quote sends back. */
export const ACTIVITY_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** GET /v1/availability covers at most this many days, both ends counted. */
export const ACTIVITY_RANGE_DAYS = 31;
/** A date may be asked about at most this far ahead (weddings and season tickets are booked far out). */
export const ACTIVITY_DAYS_AHEAD = 730;
/** At most this many tickets in one booking, all categories together, and this many of one extra. */
export const MAX_TICKETS = 100;
export const MAX_EXTRA_QUANTITY = 99;
/** At most this many ticket lines and extras in one quote. */
export const MAX_TICKET_LINES = 10;
export const MAX_EXTRAS = 20;
/** A requested start a little in the past (a slow chat) is still bookable when the business allows it. */
const PAST_SLACK_MS = 5 * 60_000;

/** The booking methods of activity/1 §7. */
export const ACTIVITY_METHODS = ["host_confirms", "instant", "partner_link"] as const;
export type ActivityMethod = (typeof ACTIVITY_METHODS)[number];

/** The states of GET /v1/book/{id} (§7.2). */
export const ACTIVITY_STATES = ["requested", "confirmed", "declined", "cancelled", "completed", "no_show"] as const;
export type ActivityState = (typeof ACTIVITY_STATES)[number];

const id = (v: unknown, field: string, from: string) => {
  if (typeof v !== "string" || !ACTIVITY_ID.test(v)) throw bad(`${field} must be an id from ${from}.`);
  return v;
};

const today = (now: number) => Math.floor(now / DAY_MS);

/** A date not passed (yesterday may be today where the business is) and at most two years ahead; its day number. */
function readDate(v: unknown, field: string, now: number): number {
  const d = dayNumber(v);
  if (Number.isNaN(d)) throw bad(`${field} must be YYYY-MM-DD.`);
  if (d < today(now) - 1) throw bad(`${field} has passed.`);
  if (d > today(now) + ACTIVITY_DAYS_AHEAD) throw bad(`${field} is more than ${ACTIVITY_DAYS_AHEAD} days ahead.`);
  return d;
}

/** What GET /v1/availability asks: one product and the days from `from` to `to`, both counted, at most 31. */
export type ActivityRange = { product: string; from: string; to: string; dates: string[] };

/**
 * GET /v1/availability?product=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD: a product id, real dates, `to` not before `from`,
 * at most 31 days, none of them passed (yesterday still counts) nor more than two years ahead. `to` may be left out
 * for one day.
 */
export function readActivityRange(url: URL, now: number = Date.now()): ActivityRange {
  const product = id(url.searchParams.get("product"), "product", "/v1/products");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to") ?? from;
  const a = readDate(from, "from", now);
  const b = readDate(to, "to", now);
  if (b < a) throw bad("to must not be before from.");
  if (b - a + 1 > ACTIVITY_RANGE_DAYS) throw bad(`At most ${ACTIVITY_RANGE_DAYS} days.`);
  const dates: string[] = [];
  for (let n = a; n <= b; n++) dates.push(isoDay(n));
  return { product, from: from as string, to: to as string, dates };
}

export type TicketLine = { category: string; quantity: number };
export type ExtraLine = { id: string; quantity: number };

/**
 * What POST /v1/quote asks about and POST /v1/book repeats: one product on one date, at one start time (UTC) unless
 * the product is sold for the whole day, tickets per category and optional extras, normalised (sorted by id, empty
 * lists left out). It is the `request` an activity offer signs.
 */
export type ActivityRequest = { product: string; date: string; start?: string; tickets: TicketLine[]; extras?: ExtraLine[] };

function lines<L>(raw: unknown, field: string, max: number, read: (l: Record<string, unknown>, f: string) => L & { key: string }): (L & { key: string })[] {
  if (!Array.isArray(raw)) throw bad(`${field} must be a list.`);
  if (raw.length > max) throw bad(`${field} has more than ${max} lines.`);
  const out = raw.map((l, i) => {
    const f = `${field}[${i}]`;
    if (!l || typeof l !== "object" || Array.isArray(l)) throw bad(`${f} must be an object.`);
    return read(l as Record<string, unknown>, f);
  });
  if (new Set(out.map((l) => l.key)).size !== out.length) throw bad(`${field} names one id twice.`);
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const quantity = (v: unknown, field: string, max: number) => {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max) throw bad(`${field} must be a whole number from 1 to ${max}.`);
  return v as number;
};

/**
 * The product, date, start, tickets and extras of POST /v1/quote and POST /v1/book. `date` is the business's local
 * date; `start`, when given, a UTC date-time that is not passed and falls within a day of `date` (whether it is one
 * of the product's start times on that date is the adapter's to say). 1 to 10 ticket lines of 1 to 100 tickets,
 * 100 at most in all; up to 20 extras of 1 to 99. Throws a 400 that names the field.
 */
export function readActivityRequest(body: Record<string, unknown>, now: number = Date.now()): ActivityRequest {
  const product = id(body.product, "product", "/v1/products");
  const d = readDate(body.date, "date", now);
  let start: string | undefined;
  if (body.start !== undefined && body.start !== null) {
    const at = dateTime(body.start);
    if (Number.isNaN(at)) throw bad("start must be a UTC date-time from /v1/availability (2027-03-12T08:30:00Z), or left out for a whole-day product.");
    if (at < now - PAST_SLACK_MS) throw bad("start has passed.");
    const day = Math.floor(at / DAY_MS);
    if (day < d - 1 || day > d + 1) throw bad("start is not on date.");
    start = isoSeconds(at);
  }
  const tickets = lines(body.tickets, "tickets", MAX_TICKET_LINES, (l, f) => {
    const category = id(l.category, `${f}.category`, "/v1/products");
    return { key: category, category, quantity: quantity(l.quantity, `${f}.quantity`, MAX_TICKETS) };
  });
  if (!tickets.length) throw bad("tickets must name at least one ticket.");
  if (tickets.reduce((n, t) => n + t.quantity, 0) > MAX_TICKETS) throw bad(`At most ${MAX_TICKETS} tickets in one booking.`);
  const extras = body.extras === undefined || body.extras === null ? [] : lines(body.extras, "extras", MAX_EXTRAS, (l, f) => {
    const x = id(l.id, `${f}.id`, "/v1/products");
    return { key: x, id: x, quantity: quantity(l.quantity, `${f}.quantity`, MAX_EXTRA_QUANTITY) };
  });
  return {
    product,
    date: isoDay(d),
    ...(start ? { start } : {}),
    tickets: tickets.map(({ category, quantity: q }) => ({ category, quantity: q })),
    ...(extras.length ? { extras: extras.map(({ id: x, quantity: q }) => ({ id: x, quantity: q })) } : {}),
  };
}

/** The number of tickets (people, mostly) a request is for. */
export const ticketCount = (r: ActivityRequest) => r.tickets.reduce((n, t) => n + t.quantity, 0);

/** `body.method` of POST /v1/book: one of activity/1's methods, and one this adapter (or this offer) allows. */
export function readActivityMethod(body: Record<string, unknown>, allowed: readonly string[]): ActivityMethod {
  const m = body.method;
  if (typeof m !== "string" || !(ACTIVITY_METHODS as readonly string[]).includes(m)) throw bad(`method must be one of ${ACTIVITY_METHODS.join(", ")}.`);
  if (!allowed.includes(m)) throw bad(`This quote cannot be booked by ${m}.`);
  return m as ActivityMethod;
}

/**
 * Signed activity offers (§6.1): order/1's and table/1's rules (offers.ts: the adapter's key, at most 15 minutes,
 * `canonical_domain`, `node_id`, a sealed `offer_id` for this connection) with `kind: "activity_offer"` and
 * `contract: "activity/1"`.
 */
export function activityOffers<T extends object>(kit: Kit<T>) {
  const base = contractOffers(kit, "activity_offer" as OfferKind);
  return {
    ...base,
    draft: (conn: Conn<T>, request: ActivityRequest, options: { keep?: unknown; validMs?: number } = {}): Record<string, unknown> => ({
      ...base.draft(conn, request as unknown as Record<string, unknown>, options),
      contract: "activity/1",
    }),
    sign: (offer: Record<string, unknown>) => base.sign(offer) as unknown as Omit<SignedContractOffer, "kind"> & { kind: "signed_activity_offer" },
  };
}

// ---------- local time ----------

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), seconds: Number(p.second) };
}

/** True for an IANA time zone this runtime knows (Europe/Rome, Asia/Dubai, UTC). */
export function isTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$|^UTC$/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** An instant as the business reads it: its local date and "HH:MM". */
export function localTime(ms: number, timeZone: string): { date: string; time: string } {
  const p = parts(ms, timeZone);
  return { date: p.date, time: `${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}` };
}

/**
 * The UTC instant (ms) of a local date and wall-clock time ("09:30" or "09:30:00") where the business is. In a DST
 * gap (a time that does not exist that night) the time an hour later; in the repeated hour, the first of the two.
 * NaN when the date or time cannot be read.
 */
export function zonedTime(date: string, time: string, timeZone: string): number {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time);
  const d = dayNumber(date);
  if (!m || Number.isNaN(d) || Number(m[1]) > 24 || Number(m[2]) > 59) return NaN;
  const wall = d * DAY_MS + (Number(m[1]) * 60 + Number(m[2])) * 60_000 + Number(m[3] ?? 0) * 1000;
  let guess = wall;
  // Two passes find the offset at that moment, also across a DST change.
  for (let i = 0; i < 2; i++) {
    const p = parts(guess, timeZone);
    guess += wall - (Date.parse(`${p.date}T00:00:00Z`) + p.minutes * 60_000 + p.seconds * 1000);
  }
  // The repeated hour: an hour earlier reads the same wall time, take the first.
  const earlier = parts(guess - 3600_000, timeZone);
  if (Date.parse(`${earlier.date}T00:00:00Z`) + earlier.minutes * 60_000 + earlier.seconds * 1000 === wall) guess -= 3600_000;
  return guess;
}

// ---------- routes ----------

export type ActivityAdapter<T extends object> = {
  /** As in stay/1 §10. */
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/location: the business, its time zone, currency and booking methods. */
  location: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/products. */
  products: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** GET /v1/availability?product=&from=&to=. */
  availability: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/quote: a signed price for one product, date, start and tickets. */
  quote: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/book: books a signed quote. */
  book: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/book/{id}. */
  bookingState: (conn: Conn<T>, id: string) => Promise<Response>;
  /** DELETE /v1/book/{id}: the customer cancels. */
  cancel?: (conn: Conn<T>, id: string) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  mayForward?: (target: URL) => boolean;
  deadlines?: { read: number; write: number };
};

export function createActivityApp<T extends object>(kit: Kit<T>, adapter: ActivityAdapter<T>): Handler {
  return createContractApp<T>(kit, {
    contract: "activity/1",
    signed: ["/v1/book"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    mayForward: adapter.mayForward,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/location" && m === "GET") return within(d.read, adapter.location(conn));
      if (path === "/v1/products" && m === "GET") return within(d.read, adapter.products(conn, url));
      if (path === "/v1/availability" && m === "GET") return within(d.read, adapter.availability(conn, url));
      if (path === "/v1/quote" && m === "POST") return within(d.read, adapter.quote(conn, body));
      if (path === "/v1/book" && m === "POST") return within(d.write, adapter.book(conn, body));
      const one = /^\/v1\/book\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      if (one && m === "GET") return within(d.read, adapter.bookingState(conn, one[1]));
      if (one && m === "DELETE" && adapter.cancel) return within(d.write, adapter.cancel(conn, one[1]));
      return null;
    },
  });
}
