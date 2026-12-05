/**
 * The client for Smoobu's API: the one file that is all about Smoobu. Each method is one question the adapter asks,
 * and names the part of Smoobu's documentation (https://docs.smoobu.com/) it rests on.
 *
 * Address: https://login.smoobu.com. Authentication: HMAC (docs: "Authentication"), four headers on every call:
 *   X-API-Key    the API key            X-Timestamp  UTC, ISO 8601, within 5 minutes of Smoobu's clock
 *   X-Nonce      a UUID v4, never reused
 *   X-Signature  base64(HMAC-SHA256(api secret, canonical)), where canonical is these lines joined by "\n", with no
 *                closing newline: method, path (with /api), the query sorted by name and RFC 3986 encoded (an empty
 *                line without one), the timestamp, the nonce, the SHA-256 hex of the body (of "" without one), the
 *                API key.
 * The legacy `Api-Key` header stopped working on 2026-10-31 (docs: changelog), so it is not used.
 *
 *   GET    /api/me                                   { id, firstName, lastName, email }
 *   GET    /api/apartments                           { apartments: [ { id, name } ] }
 *   GET    /api/apartments/{id}                      { location, timeZone, rooms: { maxOccupancy, bedrooms, ... }, currency, price, type }
 *   GET    /api/rates?apartments[]=&start_date=&end_date=
 *                                                    { data: { "<apartment id>": { "<date>": { price, min_length_of_stay, available } } } }
 *   POST   /booking/checkApartmentAvailability       { arrivalDate, departureDate, apartments: [id], customerId, guests }
 *                                                    { availableApartments: [id], prices: { "<id>": { price, currency } },
 *                                                      errorMessages: { "<id>": { errorCode, message, ... } } }
 *   POST   /api/reservations                         { arrivalDate, departureDate, apartmentId, firstName, lastName, email, ... } -> { id }
 *   GET    /api/reservations/{id}                    { id, type: "reservation" | "modification of booking" | "cancellation", apartment: { id }, ... }
 *
 * Rate limit: 700 calls a minute; a 429 carries X-RateLimit-Retry-After, the Unix time the window ends.
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { AdapterError, isoSeconds, type FetchLike } from "../../../kit/src/index.ts";

/**
 * BizPlug waits 8 seconds for a read call and 20 for a booking, and the kit answers 503 a little before that. A
 * quote here makes one call, a booking two in a row.
 */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 8_000;
const RECONNECT = "Smoobu refused the saved API key and secret; connect the account again.";

export type Apartment = { id: number; name: string };
export type ApartmentDetail = { maxOccupancy?: number; bedrooms?: number; currency?: string; timeZone?: string };
/** One day of an apartment, as /api/rates writes it. `price` is a decimal in the apartment's currency, or null. */
export type RateDay = { price: unknown; min_length_of_stay: unknown; available: unknown };
/** checkApartmentAvailability for one apartment. */
export type Availability =
  | { available: true; price: unknown; currency: unknown }
  | { available: false; errorCode?: number };
export type NewReservation = {
  arrivalDate: string;
  departureDate: string;
  apartmentId: number;
  firstName?: string;
  lastName: string;
  email: string;
  phone?: string;
  adults: number;
  children: number;
  price: number;
  priceStatus: 0;
  notice: string;
};
export type Reservation = { id: string; type: string; apartmentId?: number };

/**
 * Smoobu answered and said no (a 4xx): it did nothing. One nobody expected is a 503 to BizPlug.
 */
export class Refused extends AdapterError {
  /** The status Smoobu answered with. */
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Smoobu refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** Smoobu's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Smoobu's rate limit was reached; try again shortly.", retryAfter);
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Smoobu's ${what} was not in the documented form.`);
/** Smoobu's ids are whole numbers; some answers write them as text. */
const idOf = (v: unknown): number | null => {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : v;
  return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : null;
};

/** RFC 3986: encodeURIComponent leaves !'()* as they are; Smoobu's signature wants them encoded. */
export const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** The query as Smoobu signs it: sorted by name (then value), each part RFC 3986 encoded. The same text is sent. */
export const queryOf = (pairs: [string, string][]) =>
  pairs
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** The four headers of one signed call (docs: "Authentication", HMAC). */
export function signature(input: { method: string; path: string; query: string; body: string; apiKey: string; apiSecret: string; timestamp: string; nonce: string }) {
  const canonical = [input.method, input.path, input.query, input.timestamp, input.nonce, sha256(input.body), input.apiKey].join("\n");
  return {
    "x-api-key": input.apiKey,
    "x-timestamp": input.timestamp,
    "x-nonce": input.nonce,
    "x-signature": createHmac("sha256", input.apiSecret).update(canonical, "utf8").digest("base64"),
  };
}

/** Smoobu's address, how to reach it, and the clock its timestamps are written by. */
export type SmoobuDeps = { api: string; fetch: FetchLike; now: () => number };
export type Credentials = { apiKey: string; apiSecret: string };

export class SmoobuClient {
  private readonly deps: SmoobuDeps;
  private readonly creds: Credentials;
  constructor(deps: SmoobuDeps, creds: Credentials) {
    this.deps = deps;
    this.creds = creds;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart:
   *   - the answer, as JSON;
   *   - Smoobu said no and did nothing: `unauthorized` (401), RateLimited (429), Refused (other 4xx);
   *   - it is not known what Smoobu did: no answer in time, a 5xx, an answer that is not JSON.
   */
  private async call(method: "GET" | "POST", path: string, query: [string, string][] = [], body?: unknown): Promise<unknown> {
    const q = queryOf(query);
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers = {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...signature({ method, path, query: q, body: text, ...this.creds, timestamp: isoSeconds(this.deps.now()), nonce: randomUUID() }),
    };
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}${q ? `?${q}` : ""}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: text }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Smoobu did not answer in time.");
    }
    // A key or secret that no longer works cannot be renewed here: BizPlug tells the business to connect again.
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new RateLimited(this.retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Smoobu answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Smoobu's answer was not JSON.");
    }
  }

  /** X-RateLimit-Retry-After is the Unix time the window ends (docs: "Rate limit"); Retry-After as a fallback. */
  private retryAfterOf(res: Response) {
    const until = Number(res.headers.get("x-ratelimit-retry-after"));
    const after = Number.isFinite(until) && until > 1e9 ? until - this.deps.now() / 1000 : Number(res.headers.get("retry-after"));
    return Number.isFinite(after) && after > 0 ? Math.min(Math.ceil(after), 600) : 60;
  }

  /** The user the key belongs to: its id is the `customerId` availability checks need (docs: "Get User"). */
  async me(): Promise<{ id: number }> {
    const r = await this.call("GET", "/api/me");
    const id = record(r) ? idOf(r.id) : null;
    if (id === null) throw broken("user");
    return { id };
  }

  /** Every apartment of the user (docs: "Get Apartments"). One without an id or a name is left out. */
  async apartments(): Promise<Apartment[]> {
    const r = await this.call("GET", "/api/apartments");
    if (!record(r) || !Array.isArray(r.apartments)) throw broken("list of apartments");
    return r.apartments.flatMap((a) => {
      const id = record(a) ? idOf(a.id) : null;
      return id !== null && typeof a.name === "string" ? [{ id, name: a.name }] : [];
    });
  }

  /** One apartment: how many it sleeps, its bedrooms and its currency (docs: "Get Apartment"). */
  async apartment(id: number): Promise<ApartmentDetail> {
    const r = await this.call("GET", `/api/apartments/${id}`);
    if (!record(r)) throw broken("apartment");
    const rooms = record(r.rooms) ? r.rooms : {};
    return {
      ...(Number.isInteger(rooms.maxOccupancy) ? { maxOccupancy: rooms.maxOccupancy as number } : {}),
      ...(Number.isInteger(rooms.bedrooms) ? { bedrooms: rooms.bedrooms as number } : {}),
      ...(typeof r.currency === "string" ? { currency: r.currency } : {}),
      ...(typeof r.timeZone === "string" ? { timeZone: r.timeZone } : {}),
    };
  }

  /** The days of one apartment, `from` to `to` (docs: "Get Rates"), by date. A day Smoobu left out is not in it. */
  async rates(id: number, from: string, to: string): Promise<Map<string, RateDay>> {
    const r = await this.call("GET", "/api/rates", [["apartments[]", String(id)], ["start_date", from], ["end_date", to]]);
    if (!record(r) || !record(r.data)) throw broken("rates");
    const days = r.data[String(id)];
    // An apartment without a day in the range may be left out of `data`, or answered as an empty list.
    if (days === undefined || (Array.isArray(days) && days.length === 0)) return new Map();
    if (!record(days)) throw broken("rates");
    return new Map(Object.entries(days).filter((e): e is [string, RateDay] => record(e[1])));
  }

  /**
   * Whether one stay can be booked and what Smoobu's booking tool asks for it (docs: "Check Availability"). The
   * answer names the apartment in `availableApartments` with a price, or gives an `errorCode` for it.
   */
  async availability(id: number, stay: { arrival: string; departure: string; guests: number; customerId: number }): Promise<Availability> {
    const r = await this.call("POST", "/booking/checkApartmentAvailability", [], {
      arrivalDate: stay.arrival,
      departureDate: stay.departure,
      apartments: [id],
      customerId: stay.customerId,
      guests: stay.guests,
    });
    if (!record(r) || !Array.isArray(r.availableApartments)) throw broken("availability");
    if (r.availableApartments.some((a) => idOf(a) === id)) {
      const p = record(r.prices) ? r.prices[String(id)] : undefined;
      if (!record(p)) throw broken("availability");
      return { available: true, price: p.price, currency: p.currency };
    }
    const e = record(r.errorMessages) ? r.errorMessages[String(id)] : undefined;
    return { available: false, ...(record(e) && Number.isInteger(e.errorCode) ? { errorCode: e.errorCode as number } : {}) };
  }

  /** A new reservation (docs: "Create Reservation"). Smoobu answers its id. */
  async reserve(input: NewReservation): Promise<string> {
    const r = await this.call("POST", "/api/reservations", [], input);
    const id = record(r) ? idOf(r.id) : null;
    if (id === null) throw broken("reservation");
    return String(id);
  }

  /** One reservation (docs: "Get Reservation"): its type says whether it was cancelled. */
  async reservation(id: string): Promise<Reservation> {
    const r = await this.call("GET", `/api/reservations/${encodeURIComponent(id)}`);
    if (!record(r) || idOf(r.id) === null || typeof r.type !== "string") throw broken("reservation");
    const apartmentId = record(r.apartment) ? idOf(r.apartment.id) : null;
    return { id: String(idOf(r.id)), type: r.type, ...(apartmentId !== null ? { apartmentId } : {}) };
  }
}
