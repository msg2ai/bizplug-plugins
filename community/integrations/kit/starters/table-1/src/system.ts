/**
 * The client for Starter Tables's API: the one file that is all about the reservation system. Each method is one
 * question the adapter asks. Rewrite their insides for your system, and write next to each which page of its
 * documentation says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Tables is imaginary. Its API, as test/helpers.ts answers it (times are local to the restaurant):
 *
 *   Authorization: Bearer <the restaurant's API key>
 *   GET    /v1/restaurant                 { id, name, timezone, currency, confirms: "by_hand" | "instantly", notice_minutes? }
 *   GET    /v1/times?date=&party=         [ { time: "19:30", shift: { id, name }, duration, open, why?: "full" | "party_too_large" } ]
 *                                          [] on a day the restaurant is closed
 *   POST   /v1/bookings                   { date, time, party, name, email, phone?, note?, reference }
 *                                          201 { id, status: "pending" | "confirmed", date, time, party }   409: full
 *   GET    /v1/bookings/{id}              { id, status, date, time, party }
 *   DELETE /v1/bookings/{id}              { id, status: "cancelled", ... }       409: seated, completed or no-show
 *
 * A booking's status is one of pending, confirmed, declined, cancelled, seated, completed, no_show.
 */
import { AdapterError, validZone, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read call and 20 for a reservation; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;

export type Restaurant = { id: string; name: string; timezone: string; currency: string; confirms: "by_hand" | "instantly"; notice_minutes?: number };
/** One time a party can ask for on a day, in the restaurant's own clock. */
export type Time = { time: string; shift: { id: string; name: string }; duration: number; open: boolean; why?: string };
export type BookingStatus = "pending" | "confirmed" | "declined" | "cancelled" | "seated" | "completed" | "no_show";
export type Booking = { id: string; status: BookingStatus; date: string; time: string; party: number };
export type NewBooking = { date: string; time: string; party: number; name: string; email: string; phone?: string; note?: string; reference: string };

/** The system answered and said no (a 4xx): it did nothing. src/app.ts says what a 404 or a 409 means. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Tables refused the request (${answered}).`);
    this.answered = answered;
  }
}

const STATUSES = ["pending", "confirmed", "declined", "cancelled", "seated", "completed", "no_show"];
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Tables's ${what} was not in the documented form.`);

export class SystemClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly apiKey: string;
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.apiKey = apiKey;
  }

  /** One call: the answer as JSON; `unauthorized` (401), a rate limit (429) or Refused (other 4xx); else upstream_unavailable. */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the restaurant's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Tables did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "Starter Tables refused the saved API key; connect the restaurant again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Starter Tables's rate limit was reached; try again shortly.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Tables answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Tables's answer was not JSON.");
    }
  }

  /** Whose restaurant the key opens, its clock and how it confirms. */
  async restaurant(): Promise<Restaurant> {
    const r = await this.call("GET", "/v1/restaurant");
    if (!record(r) || typeof r.id !== "string" || typeof r.name !== "string" || !validZone(r.timezone) || typeof r.currency !== "string") throw broken("restaurant");
    const notice = Number.isInteger(r.notice_minutes) && (r.notice_minutes as number) >= 0 ? { notice_minutes: r.notice_minutes as number } : {};
    return { id: r.id, name: r.name, timezone: r.timezone, currency: r.currency, confirms: r.confirms === "instantly" ? "instantly" : "by_hand", ...notice };
  }

  /** Every time of a day (YYYY-MM-DD) for a party, in order. A time that does not say when or whether it is open is left out. */
  async times(date: string, party: number): Promise<Time[]> {
    const r = await this.call("GET", `/v1/times?${new URLSearchParams({ date, party: String(party) })}`);
    if (!Array.isArray(r)) throw broken("list of times");
    return r
      .filter((x) => record(x) && typeof x.time === "string" && /^\d{2}:\d{2}$/.test(x.time) && typeof x.open === "boolean")
      .map((x) => {
        const shift = record(x.shift) ? x.shift : {};
        return {
          time: x.time as string,
          shift: { id: String(shift.id ?? ""), name: typeof shift.name === "string" ? shift.name : "" },
          duration: Number.isInteger(x.duration) && (x.duration as number) > 0 ? (x.duration as number) : 90,
          open: x.open as boolean,
          ...(typeof x.why === "string" ? { why: x.why } : {}),
        };
      });
  }

  /** A new booking: pending (the restaurant confirms it) or confirmed. Refused(409) when the time is full. */
  async book(input: NewBooking): Promise<Booking> {
    return this.bookingOf(await this.call("POST", "/v1/bookings", input));
  }

  async booking(id: string): Promise<Booking> {
    return this.bookingOf(await this.call("GET", `/v1/bookings/${encodeURIComponent(id)}`));
  }

  /** Cancels a booking; one already cancelled answers it again. Refused(409) once the party was seated. */
  async cancel(id: string): Promise<Booking> {
    return this.bookingOf(await this.call("DELETE", `/v1/bookings/${encodeURIComponent(id)}`));
  }

  /** A booking as documented: an id that is safe in an address and fits a reservation id. */
  private bookingOf(r: unknown): Booking {
    if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || !STATUSES.includes(r.status as string)) throw broken("booking");
    return { id: r.id, status: r.status as BookingStatus, date: String(r.date ?? ""), time: String(r.time ?? ""), party: Number(r.party) };
  }
}
