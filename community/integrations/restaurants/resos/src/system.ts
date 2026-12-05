/**
 * The client for resOS's REST API v1 (https://api.resos.com/v1; OpenAPI 3.0.3 "Resos REST API" 1.2,
 * https://resos.com/openapi.json, read December 2026). One method per question the adapter asks.
 *
 *   Authorization: Basic base64("<API key>:")          the key is the username, the password is empty
 *   GET  /healthcheck                     { status, restaurantId }            the key works (401 / 403 otherwise)
 *   GET  /openingHours                    [OpeningHour]   regular (day 1-7, Monday first) and special (date) hours,
 *                                                         open/close in minutes from midnight, close may pass 1440
 *   GET  /tables                          [SeatingArea]   areas with bookable, bookableOnline, tables, combinations
 *   GET  /bookings?fromDateTime=&toDateTime=&skip=&limit=&customQuery=
 *                                         [Booking]       at most 100 a page
 *   POST /bookings                        Booking         { people, dateTime "YYYY-MM-DD HH:mm" UTC, guest, status,
 *                                                         source, comment, areaId, duration, metadata }  422: refused
 *   GET  /bookings/{id}                   Booking         404: none
 *   PUT  /bookings/{id}/cancel            Booking         status `canceled`, `canceledAt` set
 *
 * Errors are plain text today and JSON `{ error, code }` on resOS's new backend; both are read. 403 is a key whose
 * restaurant has no active REST API add-on (`api_addon_inactive`). 429 is the rate limit (60 a minute, per IP today,
 * per key on the new backend); 503 `api_paused` is resOS pausing the API.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read call and 20 for a reservation; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const PAGE = 100;
const MAX_PAGES = 5;

export type OpeningHour = {
  _id: string;
  day?: number | null;
  date?: string | null;
  endDate?: string | null;
  name?: string | null;
  isOpen?: boolean;
  open?: number | null;
  close?: number | null;
  mode?: string | null;
  special?: boolean;
  range?: "single" | "interval" | "period" | null;
  maxBookings?: number | null;
  maxGuests?: number | null;
  maxBookingsInterval?: number | null;
  maxGuestsInterval?: number | null;
  onlyCountOnlineBookings?: boolean;
  seating?: { active?: boolean; interval?: number | null; duration?: number | null } | null;
  areas?: string[] | null;
  useDurationByPeople?: boolean;
  durationByPeople?: { min?: number; max?: number; duration?: number }[] | null;
  deleted?: boolean;
};
export type SeatingArea = {
  _id: string;
  name?: string;
  bookable?: boolean;
  bookableOnline?: boolean;
  tables?: { _id?: string; seatsMin?: number; seatsMax?: number }[];
  combinations?: { _id?: string; seatsMin?: number; seatsMax?: number }[];
};
export type BookingStatus = "request" | "declined" | "approved" | "arrived" | "seated" | "left" | "no_show" | "canceled" | "deleted" | "waitlist" | "confirm" | "closed";
export type Booking = {
  _id: string;
  dateTime?: string;
  date?: string;
  time?: string;
  people?: number;
  status?: BookingStatus;
  source?: string;
  openingHourId?: string | null;
  metadata?: Record<string, unknown> | null;
  restaurant?: { name?: string; address?: string; phone?: string } | null;
  updatedAt?: string;
};
export type NewBooking = {
  people: number;
  dateTime: string;
  guest: { name: string; email: string; phone?: string; notificationEmail: boolean; notificationSms: boolean };
  status: "request" | "approved";
  source: "api";
  comment?: string;
  areaId?: string;
  openingHourId?: string;
  duration?: number;
  metadata: Record<string, string>;
  languageCode?: string;
};

/** resOS answered and said no (a 4xx other than 401, 403 and 429): it did nothing. src/app.ts says what each means. */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly said: string;
  constructor(answered: number, said: string) {
    super("upstream_unavailable", `resOS refused the request (${answered}).`);
    this.answered = answered;
    this.said = said;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `resOS's ${what} was not in the documented form.`);
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What resOS said with an error: `{ error, code }` on its new backend, plain text today. Never shown as it is. */
async function errorOf(res: Response): Promise<{ code: string; text: string }> {
  const text = (await res.text().catch(() => "")).slice(0, 300);
  try {
    const j = JSON.parse(text) as { code?: unknown; error?: unknown };
    return { code: typeof j.code === "string" ? j.code : "", text: typeof j.error === "string" ? j.error : text };
  } catch {
    return { code: "", text };
  }
}

export class ResosClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly auth: string;
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.auth = `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`;
  }

  private async call(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { authorization: this.auth, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the restaurant's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "resOS did not answer in time.");
    }
    if (res.ok) {
      try {
        return await res.json();
      } catch {
        throw broken("answer");
      }
    }
    const err = await errorOf(res);
    if (res.status === 401) throw new AdapterError("unauthorized", "resOS refused the saved API key; connect the restaurant again.");
    if (res.status === 403) throw new AdapterError("unauthorized", err.code === "api_addon_inactive" || /add-on/i.test(err.text) ? "resOS's REST API add-on is not active on this restaurant." : "resOS does not let this API key make that call.");
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after"));
      throw new AdapterError("upstream_unavailable", "resOS's rate limit was reached; try again shortly.", Number.isFinite(wait) && wait > 0 ? Math.min(Math.ceil(wait), 300) : 30);
    }
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status, err.text);
    throw new AdapterError("upstream_unavailable", err.code === "api_paused" ? "resOS has paused its API for this restaurant." : `resOS answered ${res.status}.`);
  }

  /** The restaurant the key belongs to (GET /healthcheck). */
  async restaurantId(): Promise<string> {
    const r = await this.call("GET", "/healthcheck");
    if (!record(r) || typeof r.restaurantId !== "string" || !r.restaurantId) throw broken("health check");
    return r.restaurantId;
  }

  /** Regular and special opening hours, not deleted. */
  async openingHours(): Promise<OpeningHour[]> {
    const r = await this.call("GET", "/openingHours");
    if (!Array.isArray(r)) throw broken("opening hours");
    return r.filter((h): h is OpeningHour => record(h) && typeof h._id === "string" && h.deleted !== true);
  }

  async areas(): Promise<SeatingArea[]> {
    const r = await this.call("GET", "/tables");
    if (!Array.isArray(r)) throw broken("seating areas");
    return r.filter((a): a is SeatingArea => record(a) && typeof a._id === "string");
  }

  /** Bookings from one instant to another (both UTC, inclusive), up to 500. */
  async bookings(from: string, to: string, customQuery?: string): Promise<Booking[]> {
    const out: Booking[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ fromDateTime: from, toDateTime: to, skip: String(page * PAGE), limit: String(PAGE), ...(customQuery ? { customQuery } : {}) });
      const r = await this.call("GET", `/bookings?${q}`);
      if (!Array.isArray(r)) throw broken("list of bookings");
      out.push(...r.filter((b): b is Booking => record(b) && typeof b._id === "string"));
      if (r.length < PAGE) break;
    }
    return out;
  }

  /** The most recent booking, when there is one: its embedded restaurant summary names the restaurant. */
  async latest(): Promise<Booking | null> {
    const r = await this.call("GET", `/bookings?${new URLSearchParams({ limit: "1", sort: "createdAt:-1" })}`);
    if (!Array.isArray(r)) throw broken("list of bookings");
    return r.find((b): b is Booking => record(b) && typeof b._id === "string") ?? null;
  }

  /** Bookings this adapter marked with `metadata.externalId` (the flexible filter on a nested field). */
  async byExternalId(externalId: string): Promise<Booking[]> {
    const r = await this.call("GET", `/bookings?${new URLSearchParams({ customQuery: `metadata.externalId:${externalId}`, limit: "10" })}`);
    if (!Array.isArray(r)) throw broken("list of bookings");
    return r.filter((b): b is Booking => record(b) && typeof b._id === "string" && record(b.metadata) && b.metadata.externalId === externalId);
  }

  async create(b: NewBooking): Promise<Booking> {
    const r = await this.call("POST", "/bookings", b);
    if (!record(r) || typeof r._id !== "string" || !ID.test(r._id)) throw broken("new booking");
    return r as Booking;
  }

  async booking(id: string): Promise<Booking> {
    const r = await this.call("GET", `/bookings/${encodeURIComponent(id)}`);
    if (!record(r) || typeof r._id !== "string") throw broken("booking");
    return r as Booking;
  }

  async cancel(id: string): Promise<Booking> {
    const r = await this.call("PUT", `/bookings/${encodeURIComponent(id)}/cancel`);
    if (!record(r)) throw broken("cancelled booking");
    return r as Booking;
  }
}
