/**
 * The client for Starter Calendar's API: the one file that is all about the scheduling system. Each method is one
 * question the adapter asks. Rewrite their insides for your system, and write next to each which page of its
 * documentation says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Calendar is imaginary. Its API, as test/helpers.ts answers it (prices are decimals in the major unit):
 *
 *   Authorization: Bearer <the business's API key>
 *   GET    /v1/business                     { id, name, timezone, currency, hours?: [ { day, open, close } ] }
 *   GET    /v1/services                     [ { id, name, minutes, price: number | null, description?, online,
 *                                               confirm?, page? } ]  confirm: the business accepts each one;
 *                                               page: paid in advance, booked on the business's own page
 *   GET    /v1/services/{id}/times?from=&to=
 *                                           [ "2027-03-29T08:00:00Z", ... ]: open start times, `from` to `to` (UTC)
 *   POST   /v1/appointments                 { service, start, name, email, phone?, note?, ref }
 *                                           201 { id, service, start, end, status }   409: the time is taken
 *                                           The same `ref` again answers the appointment it made (200).
 *   GET    /v1/appointments/{id}            { id, service, start, end, status }
 *   DELETE /v1/appointments/{id}            { ..., status: "cancelled" }               409: started or passed
 *   POST   /v1/appointments/{id}/move       { start } -> { ..., start, end }           409: taken, or started
 *
 *   status: "pending" | "confirmed" | "declined" | "cancelled" | "done" | "missed"
 */
import { AdapterError, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for an appointment; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;

export type Business = { id: string; name: string; timezone: string; currency: string; hours: { day: string; open: string; close: string }[] };
export type Service = { id: string; name: string; minutes: number; price: unknown; description?: string; online: boolean; confirm: boolean; page?: string };
/** `start` and `end` in milliseconds. */
export type Appointment = { id: string; service: string; start: number; end: number; status: "pending" | "confirmed" | "declined" | "cancelled" | "done" | "missed" };
export type NewAppointment = { service: string; start: string; name: string; email: string; phone?: string; note?: string; ref: string };

/** The system answered and said no (a 4xx other than 401 and 429): it did nothing. src/app.ts says what it means. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Calendar refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Calendar's ${what} was not in the documented form.`);
const STATUSES = ["pending", "confirmed", "declined", "cancelled", "done", "missed"];

export class SystemClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly apiKey: string;
  /** `apiKey` is the business's own key, as its connection token carried it. */
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.apiKey = apiKey;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart:
   *   - the answer, as JSON;
   *   - the system said no and did nothing: `unauthorized` (401), a rate limit (429), Refused (another 4xx);
   *   - it is not known what the system did: no answer in time, a 5xx, an answer that is not JSON.
   */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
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
      throw new AdapterError("upstream_unavailable", "Starter Calendar did not answer in time.");
    }
    // The key cannot be renewed: a refused one ends the connection, and BizPlug tells the business.
    if (res.status === 401) throw new AdapterError("unauthorized", "Starter Calendar refused the saved API key; connect the account again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Starter Calendar's rate limit was reached; try again shortly.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Calendar answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Calendar's answer was not JSON.");
    }
  }

  /** Whose account the key opens: its name, time zone, currency and usual hours. */
  async business(): Promise<Business> {
    const r = await this.call("GET", "/v1/business");
    if (!record(r) || typeof r.id !== "string" || typeof r.name !== "string" || typeof r.timezone !== "string" || typeof r.currency !== "string") throw broken("business");
    const hours = (Array.isArray(r.hours) ? r.hours : []).filter((h): h is Business["hours"][number] => record(h) && typeof h.day === "string" && typeof h.open === "string" && typeof h.close === "string");
    return { id: r.id, name: r.name, timezone: r.timezone, currency: r.currency, hours };
  }

  /** Every service of the account. One that does not say its id, its name or its length is left out. */
  async services(): Promise<Service[]> {
    const r = await this.call("GET", "/v1/services");
    if (!Array.isArray(r)) throw broken("list of services");
    return r
      .filter((s) => record(s) && typeof s.id === "string" && typeof s.name === "string" && Number.isInteger(s.minutes))
      .map((s) => ({
        id: s.id,
        name: s.name,
        minutes: s.minutes,
        price: s.price ?? null,
        ...(typeof s.description === "string" ? { description: s.description } : {}),
        online: s.online !== false,
        confirm: s.confirm === true,
        ...(typeof s.page === "string" ? { page: s.page } : {}),
      }));
  }

  /** The open start times of a service from `from` to `to` (UTC instants), in milliseconds, in order. */
  async times(serviceId: string, from: number, to: number): Promise<number[]> {
    const q = new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    const r = await this.call("GET", `/v1/services/${encodeURIComponent(serviceId)}/times?${q}`);
    if (!Array.isArray(r)) throw broken("open times");
    return r.map((t) => Date.parse(String(t))).filter((t) => !Number.isNaN(t)).sort((a, b) => a - b);
  }

  /** A new appointment. Refused(409) when the time was taken. A repeat with the same `ref` answers the first. */
  async create(input: NewAppointment): Promise<Appointment> {
    return this.appointmentOf(await this.call("POST", "/v1/appointments", input));
  }

  async appointment(id: string): Promise<Appointment> {
    return this.appointmentOf(await this.call("GET", `/v1/appointments/${encodeURIComponent(id)}`));
  }

  /** Refused(409) when it has started or passed. */
  async cancel(id: string): Promise<Appointment> {
    return this.appointmentOf(await this.call("DELETE", `/v1/appointments/${encodeURIComponent(id)}`));
  }

  /** The same appointment at another time. Refused(409) when that time is taken, or this one has started. */
  async move(id: string, start: string): Promise<Appointment> {
    return this.appointmentOf(await this.call("POST", `/v1/appointments/${encodeURIComponent(id)}/move`, { start }));
  }

  /** An appointment as documented: an id that is safe in an address, a known status, real times. */
  private appointmentOf(r: unknown): Appointment {
    if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || typeof r.service !== "string" || !STATUSES.includes(r.status as string)) throw broken("appointment");
    const start = Date.parse(String(r.start));
    const end = Date.parse(String(r.end));
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start) throw broken("appointment");
    return { id: r.id, service: r.service, start, end, status: r.status as Appointment["status"] };
  }
}
