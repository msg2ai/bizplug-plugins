/**
 * The client for Starter Rentals's API: the one file that is all about the booking system. Each method is one
 * question the adapter asks. Rewrite their insides for your system, and write next to each which page of its
 * documentation says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Rentals is imaginary. Its API, as test/helpers.ts answers it (amounts are decimals in the major unit,
 * times are UTC, `2027-03-12T09:00:00Z`, and every range is [from, to)):
 *
 *   Authorization: Bearer <the business's API key>
 *   GET  /v1/shop                       { name, currency, timezone, prices_include_tax, notice_minutes? }
 *   GET  /v1/branches                   [ { id, name, address?, city?, postal_code?, country? } ]
 *   GET  /v1/items                      [ { id, name, kind: "rental" | "addon", type?, description?, stock,
 *                                           hourly?, daily?, deposit?, price? (an add-on's, per rental) } ]
 *   GET  /v1/availability?from=&to=&branch=&quantity=[&item=]
 *                                       [ { item, free, open: [ { from, to } ] } ]   free: how many are free throughout;
 *                                                                                    open: when `quantity` are free
 *   POST /v1/quotes                     { item, from, to, quantity, extras: [ { item, quantity } ], branch }
 *                                       { available: true, total, lines: [ { item, label, quantity, unit?, units?, unit_price?, total } ] }
 *                                       { available: false, reason: "booked" | "closed" | "too_short" | ... }
 *   POST /v1/bookings                   { ...the quote's, status: "option" | "confirmed", reference, customer, note }
 *                                       201 { id, status, item, from, to, updated_at }          409: no longer free
 *   GET  /v1/bookings?reference=        [ booking ]
 *   GET  /v1/bookings/{id}              booking; status: option, confirmed, declined, cancelled, out, returned, no_show
 *   POST /v1/bookings/{id}/cancel       booking                                                  409: out or returned
 */
import { AdapterError, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a booking; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;

export type Shop = { name: string; currency: string; timezone: string; prices_include_tax: boolean; notice_minutes?: number };
export type Branch = { id: string; name: string; address?: string; city?: string; postal_code?: string; country?: string };
/** A rental (`kind: "rental"`, what is rented) or an add-on (`kind: "addon"`, an extra to a rental). Amounts as written. */
export type Item = { id: string; name: string; kind: "rental" | "addon"; type?: string; description?: string; stock: number; hourly?: unknown; daily?: unknown; deposit?: unknown; price?: unknown };
export type Free = { item: string; free: number; open: { from: string; to: string }[] };
export type QuoteLine = { item: string; label: string; quantity: number; unit?: string; units?: number; unit_price?: unknown; total: unknown };
export type Priced = { available: true; total: unknown; lines: QuoteLine[] } | { available: false; reason: string };
export type Booking = { id: string; status: string; item?: string; from?: string; to?: string; updated_at?: string };
export type Ask = { item: string; from: string; to: string; quantity: number; extras: { item: string; quantity: number }[]; branch: string };
export type NewBooking = Ask & { status: "option" | "confirmed"; reference: string; customer: { name: string; email: string; phone?: string }; note: string };

/**
 * The booking system answered and said no (a 4xx other than 401): it did nothing. Where src/app.ts knows what a
 * refusal means it says so (a 409 for a booking is "taken since the quote"); any other is a 503 to BizPlug.
 */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Rentals refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Rentals's ${what} was not in the documented form.`);

export class RentalsClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly apiKey: string;
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.apiKey = apiKey;
  }

  /** One call: the answer as JSON; `unauthorized` (401) or Refused (other 4xx) when it did nothing; else a 503. */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Rentals did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "Starter Rentals refused the saved API key; connect the account again.");
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Rentals answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Rentals's answer was not JSON.");
    }
  }

  async shop(): Promise<Shop> {
    const r = await this.call("GET", "/v1/shop");
    if (!record(r) || typeof r.name !== "string" || typeof r.currency !== "string" || typeof r.timezone !== "string") throw broken("shop");
    const notice = Number.isInteger(r.notice_minutes) && (r.notice_minutes as number) >= 0 ? { notice_minutes: r.notice_minutes as number } : {};
    return { name: r.name, currency: r.currency, timezone: r.timezone, prices_include_tax: r.prices_include_tax === true, ...notice };
  }

  async branches(): Promise<Branch[]> {
    const r = await this.call("GET", "/v1/branches");
    if (!Array.isArray(r)) throw broken("list of branches");
    return r.filter((x): x is Branch => record(x) && typeof x.id === "string" && typeof x.name === "string");
  }

  /** Every item. One that does not say its id, name, kind or stock is left out. */
  async items(): Promise<Item[]> {
    const r = await this.call("GET", "/v1/items");
    if (!Array.isArray(r)) throw broken("list of items");
    return r.filter((x): x is Item => record(x) && typeof x.id === "string" && typeof x.name === "string" && (x.kind === "rental" || x.kind === "addon") && Number.isInteger(x.stock));
  }

  async availability(q: { from: string; to: string; branch: string; quantity: number; item?: string }): Promise<Free[]> {
    const r = await this.call("GET", `/v1/availability?${new URLSearchParams({ from: q.from, to: q.to, branch: q.branch, quantity: String(q.quantity), ...(q.item ? { item: q.item } : {}) })}`);
    if (!Array.isArray(r)) throw broken("availability");
    return r
      .filter((x) => record(x) && typeof x.item === "string" && Number.isInteger(x.free))
      .map((x) => ({ item: x.item, free: x.free, open: Array.isArray(x.open) ? x.open.filter((w: unknown) => record(w) && typeof w.from === "string" && typeof w.to === "string") : [] }));
  }

  /** The price of one rental, as the booking system counts it: the adapter never adds up a price of its own. */
  async quote(ask: Ask): Promise<Priced> {
    const r = await this.call("POST", "/v1/quotes", ask);
    if (record(r) && r.available === false) return { available: false, reason: typeof r.reason === "string" ? r.reason : "" };
    if (!record(r) || r.available !== true || !Array.isArray(r.lines)) throw broken("quote");
    return { available: true, total: r.total, lines: r.lines.filter((x): x is QuoteLine => record(x) && typeof x.item === "string" && typeof x.label === "string" && Number.isInteger(x.quantity)) };
  }

  /** A new booking. Refused(409) when it is no longer free. */
  async book(input: NewBooking): Promise<Booking> {
    return this.bookingOf(await this.call("POST", "/v1/bookings", input));
  }

  /** The bookings made with `reference`: how a booking whose answer was lost is found instead of made twice. */
  async byReference(reference: string): Promise<Booking[]> {
    const r = await this.call("GET", `/v1/bookings?${new URLSearchParams({ reference })}`);
    if (!Array.isArray(r)) throw broken("list of bookings");
    return r.map((x) => this.bookingOf(x));
  }

  async booking(id: string): Promise<Booking> {
    return this.bookingOf(await this.call("GET", `/v1/bookings/${encodeURIComponent(id)}`));
  }

  /** Refused(409) when the rental has started or ended. */
  async cancel(id: string): Promise<Booking> {
    return this.bookingOf(await this.call("POST", `/v1/bookings/${encodeURIComponent(id)}/cancel`));
  }

  /** A booking as documented: an id that is safe in an address and fits a booking id, and a status. */
  private bookingOf(r: unknown): Booking {
    if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || typeof r.status !== "string") throw broken("booking");
    const text = (k: string) => (typeof r[k] === "string" ? { [k]: r[k] as string } : {});
    return { id: r.id, status: r.status, ...text("item"), ...text("from"), ...text("to"), ...text("updated_at") };
  }
}
