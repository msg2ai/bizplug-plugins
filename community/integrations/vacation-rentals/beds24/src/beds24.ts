/**
 * The client for Beds24's API V2 (https://beds24.com/api/v2, OpenAPI file https://beds24.com/api/v2/apiV2.yaml, guide
 * https://wiki.beds24.com/index.php/API_V2.0): the one file that is all about Beds24. What each call is, from the
 * documentation, and where it is not documented ([?], README: Not verified against a live Beds24 account):
 *
 *   GET    /authentication/setup      header code: <invite code>        { token, expiresIn, refreshToken }
 *   GET    /authentication/token      header refreshToken               { token, expiresIn }   (no new refresh token)
 *   DELETE /authentication/token      header refreshToken               the refresh token ends
 *   GET    /authentication/details    header token                      { validToken, token: { scopes, onlyPropertyId, ... } }
 *   GET    /properties?includeAllRooms=true                             { success, data: [ { id, name, currency, roomTypes: [ { id, name, qty, maxPeople, ... } ] } ] }
 *   GET    /inventory/rooms/calendar?roomId=&startDate=&endDate=&include...=true
 *                                                                       { data: [ { roomId, calendar: [ { from, to, numAvail, minStay, override, price1 } ] } ] }
 *   GET    /inventory/rooms/offers?roomId=&arrival=&departure=&numAdults=&numChildren=
 *                                                                       { data: [ { roomId, offers: [ { offerId, offerName, price, unitsAvailable } ] } ] }
 *   POST   /bookings                  [ { roomId, status, arrival, departure, ... } ]   201 [ { success, new: { id }, errors } ]
 *   GET    /bookings?id=&status=...                                     { data: [ { id, status, ... } ] }
 *
 * Every call but /authentication carries the access token in a header named `token` (not Authorization). Amounts
 * are JSON numbers in the property's currency (major unit). A refusal is { success: false, type: "error", code, error }.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a booking; a read here may first renew the access token. */
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Beds24 refused this connection's access; connect again with a new invite code.";

export type Beds24Room = { id: number; propertyId: number; name: string; maxPeople: number; qty?: number; minStay?: number };
export type Beds24Property = { id: number; name: string; currency: string; checkInStart?: string; checkOutEnd?: string; rooms: Beds24Room[] };
/** One entry of Beds24's calendar: a run of days, `from` to `to`, that share their values. */
export type Beds24Span = { from: string; to: string; numAvail?: unknown; minStay?: unknown; override?: unknown; price1?: unknown };
export type Beds24Offer = { offerId: number; offerName?: string; price: unknown; unitsAvailable: number };
export type Beds24Booking = { id: number; status: string };
export type NewBooking = {
  roomId: number;
  arrival: string;
  departure: string;
  numAdult: number;
  numChild: number;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  /** Beds24 does not price a booking made by API: the signed total is written on it. */
  price: number;
  notes: string;
};

/** Beds24 answered and said no (a 4xx other than 401 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Beds24 refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** Beds24's credit limit for the account (429, or "Usage limit exceeded"): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Beds24's credit limit for this account was reached; try again shortly.", retryAfter);
  }
}

/** Beds24 refused the access token (401, or 403 for a token that ended): the caller asks for a new one once. */
export class TokenRefused extends Error {}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const int = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : undefined);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Beds24's ${what} was not in the documented form.`);

/** Seconds until Beds24's five-minute credit window starts again: both spellings the documentation gives. [?] */
const retryAfterOf = (res: Response) => {
  const n = Number(res.headers.get("x-fivemincreditlimit-resetsin") ?? res.headers.get("x-five-min-limit-resets-in") ?? res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 60;
};

export type Beds24Deps = { api: string; fetch: FetchLike };

/** One request, without the access token: the /authentication calls and the ones that carry it. */
async function send(deps: Beds24Deps, method: "GET" | "POST" | "DELETE", path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
  try {
    return await deps.fetch(`${deps.api}${path}`, {
      method,
      headers: { accept: "application/json", ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
      // Never followed: a token must not travel to another address.
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Beds24 did not answer in time.");
  }
}

async function jsonOf(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new AdapterError("upstream_unavailable", "Beds24's answer was not JSON.");
  }
}

/**
 * An invite code (made in Beds24 under Settings > Marketplace > API, valid 24 hours, usable once) exchanged for a
 * refresh token. Null when Beds24 does not take the code.
 */
export async function setup(deps: Beds24Deps, inviteCode: string): Promise<{ refreshToken: string; token: string; expiresIn: number } | null> {
  const res = await send(deps, "GET", "/authentication/setup", { code: inviteCode, deviceName: "BizPlug" });
  if (res.status === 429) throw new RateLimited(retryAfterOf(res));
  if (res.status >= 400 && res.status < 500) return null;
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Beds24 answered ${res.status}.`);
  const r = await jsonOf(res);
  if (!record(r) || typeof r.refreshToken !== "string" || !r.refreshToken || typeof r.token !== "string" || !r.token) throw broken("answer to the invite code");
  return { refreshToken: r.refreshToken, token: r.token, expiresIn: int(r.expiresIn) ?? 3600 };
}

/** A new access token for a refresh token. Null when Beds24 no longer takes the refresh token. */
export async function renew(deps: Beds24Deps, refreshToken: string): Promise<{ token: string; expiresIn: number } | null> {
  const res = await send(deps, "GET", "/authentication/token", { refreshToken });
  if (res.status === 429) throw new RateLimited(retryAfterOf(res));
  if (res.status >= 400 && res.status < 500) return null;
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Beds24 answered ${res.status}.`);
  const r = await jsonOf(res);
  // expiresIn: the guide says 24 hours, its examples say 86400 and 3600; what Beds24 answers is used. [?]
  if (!record(r) || typeof r.token !== "string" || !r.token) throw broken("access token");
  return { token: r.token, expiresIn: int(r.expiresIn) ?? 3600 };
}

/** Ends a refresh token at Beds24 (the business disconnected). Whatever Beds24 answers, nothing more is done. */
export async function revoke(deps: Beds24Deps, refreshToken: string): Promise<void> {
  await send(deps, "DELETE", "/authentication/token", { refreshToken }).catch(() => undefined);
}

/** One connection's calls. `access` gives the access token; given the one Beds24 just refused, a new one. */
export class Beds24Client {
  private readonly deps: Beds24Deps;
  private readonly access: (refused?: string) => Promise<string>;
  constructor(deps: Beds24Deps, access: (refused?: string) => Promise<string>) {
    this.deps = deps;
    this.access = access;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart:
   *   - the answer, as JSON;
   *   - Beds24 said no and did nothing: `unauthorized`, RateLimited (429), Refused (other 4xx);
   *   - it is not known what Beds24 did: no answer in time, a 5xx, an answer that is not JSON.
   * A token Beds24 refuses is renewed once, and the call made again.
   */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let refused: string | undefined;
    for (;;) {
      const token = await this.access(refused);
      const res = await send(this.deps, method, path, { token }, body);
      // 401 "Token not valid"; 403 is a token that ended, or a scope the invite code did not give (guide: FAQ).
      if ((res.status === 401 || res.status === 403) && refused === undefined) {
        refused = token;
        continue;
      }
      if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
      if (res.status === 429) throw new RateLimited(retryAfterOf(res));
      if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
      if (!res.ok) throw new AdapterError("upstream_unavailable", `Beds24 answered ${res.status}.`);
      const r = await jsonOf(res);
      // The credit limit may also come as an answer that says so (guide: FAQ "credit limit"). [?]
      if (record(r) && r.success === false && /usage limit|credit/i.test(String(r.error ?? ""))) throw new RateLimited(retryAfterOf(res));
      return r;
    }
  }

  /** A GET list answer's `data`, or a broken answer. */
  private async data(path: string, what: string): Promise<unknown[]> {
    const r = await this.call("GET", path);
    if (!record(r) || r.success !== true || !Array.isArray(r.data)) throw broken(what);
    return r.data;
  }

  /** What the access token may do: its scopes (read:properties, all:bookings, ...). */
  async scopes(): Promise<string[]> {
    const r = await this.call("GET", "/authentication/details");
    if (!record(r) || !record(r.token) || !Array.isArray(r.token.scopes)) throw broken("token details");
    return r.token.scopes.filter((s): s is string => typeof s === "string");
  }

  /** The account's properties with their room types (at most 5 pages, about 500 properties). */
  async properties(): Promise<Beds24Property[]> {
    const out: Beds24Property[] = [];
    for (let page = 1; page <= 5; page++) {
      const r = await this.call("GET", `/properties?${new URLSearchParams({ includeAllRooms: "true", ...(page > 1 ? { page: String(page) } : {}) })}`);
      if (!record(r) || r.success !== true || !Array.isArray(r.data)) throw broken("list of properties");
      for (const p of r.data) {
        if (!record(p) || !int(p.id)) continue;
        const rooms = (Array.isArray(p.roomTypes) ? p.roomTypes : [])
          .filter((x): x is Record<string, unknown> => record(x) && Boolean(int(x.id)) && typeof x.name === "string" && Boolean(int(x.maxPeople)))
          .map((x) => ({ id: x.id as number, propertyId: p.id as number, name: x.name as string, maxPeople: x.maxPeople as number, ...(int(x.qty) ? { qty: x.qty as number } : {}), ...(int(x.minStay) ? { minStay: x.minStay as number } : {}) }));
        out.push({
          id: p.id as number,
          name: typeof p.name === "string" ? p.name : "",
          currency: typeof p.currency === "string" ? p.currency.trim().toUpperCase() : "",
          ...(typeof p.checkInStart === "string" && /^\d{1,2}:\d{2}$/.test(p.checkInStart) ? { checkInStart: p.checkInStart.padStart(5, "0") } : {}),
          ...(typeof p.checkOutEnd === "string" && /^\d{1,2}:\d{2}$/.test(p.checkOutEnd) ? { checkOutEnd: p.checkOutEnd.padStart(5, "0") } : {}),
          rooms,
        });
      }
      if (!record(r.pages) || r.pages.nextPageExists !== true) break;
    }
    return out;
  }

  /** The calendar of one room type, `from` to `to` (both nights included). */
  async calendar(roomId: number, from: string, to: string): Promise<Beds24Span[]> {
    const q = new URLSearchParams({ roomId: String(roomId), startDate: from, endDate: to, includeNumAvail: "true", includeMinStay: "true", includeOverride: "true", includePrices: "true" });
    const data = await this.data(`/inventory/rooms/calendar?${q}`, "calendar");
    const room = data.find((d) => record(d) && d.roomId === roomId);
    if (!room) return [];
    if (!record(room) || !Array.isArray(room.calendar)) throw broken("calendar");
    return room.calendar.filter((s): s is Beds24Span => record(s) && typeof s.from === "string" && typeof s.to === "string");
  }

  /** Beds24's own prices for one exact stay: its offers, each with the stay's price. Empty when none can be booked. */
  async offers(roomId: number, stay: { check_in: string; check_out: string; adults: number; children: number }): Promise<Beds24Offer[]> {
    const q = new URLSearchParams({ roomId: String(roomId), arrival: stay.check_in, departure: stay.check_out, numAdults: String(stay.adults), numChildren: String(stay.children) });
    const data = await this.data(`/inventory/rooms/offers?${q}`, "offers");
    const room = data.find((d) => record(d) && d.roomId === roomId);
    if (!room) return [];
    if (!record(room) || !Array.isArray(room.offers)) throw broken("offers");
    return room.offers.filter((o): o is Beds24Offer => record(o) && Boolean(int(o.offerId)) && Number.isInteger(o.unitsAvailable));
  }

  /**
   * A booking with the status "request": it waits in Beds24 for the host, who confirms or cancels it there. Beds24
   * checks the room is free first (actions.checkAvailability). Refused(409) when it is not.
   */
  async request(b: NewBooking): Promise<number> {
    const r = await this.call("POST", "/bookings", [{ ...b, status: "request", actions: { checkAvailability: true } }]);
    const item = Array.isArray(r) && r.length === 1 && record(r[0]) ? r[0] : null;
    if (!item) throw broken("answer to the booking");
    // The id of a new booking is in `new`; the documentation shows no example of it. [?]
    const id = record(item.new) ? int(item.new.id) : undefined;
    if (id) return id;
    // Nothing was made: Beds24 says why in errors[]. A room that is not free is "taken since the quote". [?]
    const errors = Array.isArray(item.errors) ? item.errors.map((e) => (record(e) ? String(e.message ?? "") : "")).join(" ") : "";
    if (item.success === false && errors) throw new Refused(/availab|not free|full|occupied|no room|booked/i.test(errors) ? 409 : 422);
    // Beds24 answered without saying whether a booking was made.
    throw broken("answer to the booking");
  }

  /** A booking by its id, cancelled ones included. Null when Beds24 knows none. */
  async booking(id: number): Promise<Beds24Booking | null> {
    const q = new URLSearchParams({ id: String(id) });
    for (const s of ["confirmed", "request", "new", "cancelled", "black", "inquiry"]) q.append("status", s);
    const data = await this.data(`/bookings?${q}`, "booking");
    const b = data.find((d) => record(d) && d.id === id);
    return b && record(b) && typeof b.status === "string" ? { id, status: b.status } : null;
  }
}
