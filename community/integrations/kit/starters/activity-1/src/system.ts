/**
 * The client for Starter Tours's API: the one file that is all about the booking system. Each method is one question
 * the adapter asks. Rewrite their insides for your system, and write next to each which page of its documentation
 * says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Tours is imaginary. Its API, as test/helpers.ts answers it (amounts are decimals in the major unit, times
 * are wall-clock times in the company's time zone):
 *
 *   Authorization: Bearer <the business's API key>
 *   GET  /v1/company                      { id, name, currency, timezone, phone?, website? }
 *   GET  /v1/tours                        [ { id, name, description?, duration_minutes?, meeting_point?, start_times: ["09:30"] or [] for
 *                                             a whole day, instant_confirmation, max_group?, ticket_types: [ { id, name, price, min_age?,
 *                                             max_age? } ], extras: [ { id, name, price, per: "booking" | "person" } ], free_cancellation_hours? } ]
 *   GET  /v1/tours/{id}/departures?from=&to=
 *                                         [ { date, time: "09:30" | null, status: "open" | "sold_out" | "closed", seats_left: n | null,
 *                                             prices: { <ticket type>: price } } ], `to` included
 *   POST /v1/bookings                     201 { id, reference, status: "confirmed" | "pending" }   409: not enough seats, 422: price changed
 *   GET  /v1/bookings?external_ref=       [ booking ]: finds a booking whose answer was lost
 *   GET  /v1/bookings/{id}                { id, reference, status, tour, date, time, people, updated_at }
 *   POST /v1/bookings/{id}/cancel         { id, status: "cancelled", refund? }                       409: past the cut-off
 */
import { AdapterError, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a booking; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;

export type Company = { id: string; name: string; currency: string; timezone: string; phone?: string; website?: string };
export type TicketType = { id: string; name: string; price: unknown; min_age?: number; max_age?: number };
export type Extra = { id: string; name: string; price: unknown; per: "booking" | "person" };
export type Tour = {
  id: string;
  name: string;
  description?: string;
  duration_minutes?: number;
  meeting_point?: string;
  start_times: string[];
  instant_confirmation: boolean;
  max_group?: number;
  ticket_types: TicketType[];
  extras: Extra[];
  free_cancellation_hours?: number;
};
export type Departure = { date: string; time: string | null; status: "open" | "sold_out" | "closed"; seats_left: number | null; prices: Record<string, unknown> };
export type Booking = { id: string; reference: string; status: string; tour?: string; date?: string; time?: string | null; people?: number; updated_at?: string; refund?: unknown };
export type NewBooking = {
  tour: string;
  date: string;
  time: string | null;
  tickets: { type: string; quantity: number }[];
  extras: { id: string; quantity: number }[];
  contact: { name: string; email: string; phone?: string };
  note: string;
  /** The total quoted, in the major unit: the booking system refuses (422) when its own price is another. */
  total: number;
  /** Made from the offer: the same offer always sends the same one. */
  external_ref: string;
};

/** The booking system answered and said no (a 4xx other than 401 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Tours refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Tours's ${what} was not in the documented form.`);

export class SystemClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly apiKey: string;
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.apiKey = apiKey;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart: the answer as JSON; the
   * booking system said no and did nothing (`unauthorized`, Refused, or a 429 with its Retry-After); or it is not known
   * what it did (no answer in time, a 5xx, an answer that is not JSON): `upstream_unavailable`.
   */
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
      throw new AdapterError("upstream_unavailable", "Starter Tours did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "Starter Tours refused the saved API key; connect the account again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Starter Tours's rate limit was reached.", Math.min(Number(res.headers.get("retry-after")) || 60, 600));
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Tours answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Tours's answer was not JSON.");
    }
  }

  async company(): Promise<Company> {
    const r = await this.call("GET", "/v1/company");
    if (!record(r) || !str(r.id) || !str(r.name) || !str(r.currency) || !str(r.timezone)) throw broken("company");
    return { id: r.id, name: r.name, currency: r.currency, timezone: r.timezone, ...(str(r.phone) ? { phone: r.phone } : {}), ...(str(r.website) ? { website: r.website } : {}) };
  }

  /** Every tour. One without an id, a name, its start times or its ticket types is left out. */
  async tours(): Promise<Tour[]> {
    const r = await this.call("GET", "/v1/tours");
    if (!Array.isArray(r)) throw broken("list of tours");
    return r
      .filter((t): t is Tour => record(t) && str(t.id) && str(t.name) && Array.isArray(t.start_times) && t.start_times.every(str) && Array.isArray(t.ticket_types))
      .map((t) => ({
        ...t,
        instant_confirmation: t.instant_confirmation === true,
        ticket_types: t.ticket_types.filter((x) => record(x) && str(x.id) && str(x.name)),
        extras: (Array.isArray(t.extras) ? t.extras : []).filter((x) => record(x) && str(x.id) && str(x.name) && (x.per === "booking" || x.per === "person")),
      }));
  }

  /** One entry per departure of a tour from `from` to `to`, both included (YYYY-MM-DD). */
  async departures(tourId: string, from: string, to: string): Promise<Departure[]> {
    const r = await this.call("GET", `/v1/tours/${encodeURIComponent(tourId)}/departures?${new URLSearchParams({ from, to })}`);
    if (!Array.isArray(r)) throw broken("departures");
    return r
      .filter((d) => record(d) && str(d.date) && (d.time === null || str(d.time)) && ["open", "sold_out", "closed"].includes(d.status as string))
      .map((d) => ({ date: d.date, time: d.time, status: d.status, seats_left: Number.isInteger(d.seats_left) && d.seats_left >= 0 ? d.seats_left : null, prices: record(d.prices) ? d.prices : {} }));
  }

  /** A new booking. Refused(409) when the seats were taken, Refused(422) when the price is not the one sent. */
  async book(input: NewBooking): Promise<Booking> {
    return bookingOf(await this.call("POST", "/v1/bookings", input));
  }

  /** The booking made with this external reference, if one was. */
  async findByRef(ref: string): Promise<Booking | null> {
    const r = await this.call("GET", `/v1/bookings?${new URLSearchParams({ external_ref: ref })}`);
    if (!Array.isArray(r)) throw broken("list of bookings");
    return r.length ? bookingOf(r[0]) : null;
  }

  async booking(id: string): Promise<Booking> {
    return bookingOf(await this.call("GET", `/v1/bookings/${encodeURIComponent(id)}`));
  }

  /** Cancels; cancelling a cancelled booking answers it again. Refused(409) past the cut-off. */
  async cancel(id: string): Promise<Booking> {
    return bookingOf(await this.call("POST", `/v1/bookings/${encodeURIComponent(id)}/cancel`, {}));
  }
}

/** A booking as documented: an id that is safe in an address and a status. */
function bookingOf(r: unknown): Booking {
  if (!record(r) || !str(r.id) || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || !str(r.status)) throw broken("booking");
  return r as Booking;
}
