/**
 * SimplyBook.me's JSON-RPC 2.0 API (https://simplybook.me/en/api/developer-api/tab/doc_api, with the response
 * examples of https://help.simplybook.me/index.php/Company_public_service_methods), one client per connection.
 *
 *   login service   POST <api>/login         getToken(companyLogin, apiKey)              -> token (public service)
 *                                            getUserToken(companyLogin, userLogin, key)  -> token (admin service)
 *   public service  POST <api>/              headers X-Company-Login, X-Token
 *                   getCompanyInfo, getEventList, getUnitList, getPluginStatuses, getCompanyParam,
 *                   getStartTimeMatrix, getAvailableUnits, getAdditionalFields, book, getBookingDetails, rescheduleBook
 *   admin service   POST <api>/admin/        headers X-Company-Login, X-User-Token
 *                   cancelBooking(id)        (the public service has no cancel)
 *
 * Every request is `{ "jsonrpc": "2.0", "method", "params": [...], "id" }`; an answer carries `result` or
 * `error: { code, message }`. Documented error codes this client tells apart: -32600 (Access denied: an unknown or
 * expired token), -32080 (appointment not found), -32085 (signature error), -32001 (plugin not activated),
 * -32602 (invalid params). Every other refusal is an `RpcError` with its code, never its message (it may repeat what
 * a customer typed).
 *
 * Dates and times SimplyBook.me reads and writes are the company's own local time (`Y-m-d`, `H:i:s`,
 * `Y-m-d H:i:s`). Numbers and booleans come back as text ("60", "1"), as the documented examples show.
 */
import { createHash } from "node:crypto";
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for an appointment. A read may need a token first: two calls fit. */
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 12_000;
/** A token is asked for again after this long, and at once when SimplyBook.me answers "Access denied". */
export const TOKEN_TTL_MS = 20 * 60_000;
const MAX_TOKENS = 2_000;

/** JSON-RPC error codes the API documents. */
export const ACCESS_DENIED = -32600;
export const NOT_FOUND = -32080;
export const SIGNATURE_ERROR = -32085;

/** SimplyBook.me answered the call with a JSON-RPC error: it refused, and did nothing. The caller decides what it means. */
export class RpcError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`SimplyBook.me refused the call (${code}).`);
    this.code = code;
  }
}

/** What a business gives to connect (the connection carries it, sealed). */
export type Credentials = {
  /** The company login: the first part of <login>.simplybook.me. */
  login: string;
  /** The API plugin's API key. */
  key: string;
  /** Optional: a user's login and API User Key (`api_user_key_...`), for the admin service (cancel). */
  user?: { login: string; key: string };
};

export type SbCompany = { login: string; name: string; timezone: string; address1?: string; address2?: string; city?: string; country_id?: string; phone?: string; web?: string | null };
export type SbEvent = {
  id: string;
  name: string;
  description?: string;
  duration: string | number;
  price?: string | number | null;
  currency?: string | null;
  is_public?: string | number;
  is_active?: string | number;
  is_recurring?: string | number;
  /** The performers (units) that give this service: a list of ids, or ids as keys. Absent or empty: any. */
  unit_map?: unknown;
};
export type SbUnit = { id: string; name: string; is_active?: string | number; is_visible?: string | number; position?: string | number };
export type SbField = { name: string; title?: string; type?: string; default?: unknown; is_null?: unknown };
/** One item of `book`'s `bookings` (the "book response" example). */
export type SbBooking = { id: string; event_id?: string; unit_id?: string; start_date_time: string; end_date_time: string; is_confirmed?: string | number; hash: string };
export type SbBookResult = { require_confirm?: boolean; bookings: SbBooking[] };
/** getBookingDetails: the fields this adapter reads (README: not verified). */
export type SbDetails = { id?: string; event_id?: string; unit_id?: string; start_date_time?: string; end_date_time?: string; is_confirmed?: string | number; is_confirm?: string | number; approve_status?: string; status?: string };

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `SimplyBook.me's ${what} was not in the documented form.`);
const idText = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? String(v) : typeof v === "string" && /^\d{1,12}$/.test(v) ? v : null);
/** A list the API gives as an object keyed by id (PHP's associative array) or as an array. An empty PHP array is `[]`. */
const itemsOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : record(v) ? Object.values(v) : []);

/** md5(id . hash . secret): the signature getBookingDetails and rescheduleBook take ("Using of API secret key"). */
export const signOf = (id: string, hash: string, secret: string) => createHash("md5").update(`${id}${hash}${secret}`).digest("hex");

/** Tokens, kept in memory per credentials (by a hash of them, never the key itself as a map key). */
export class TokenCache {
  private readonly map = new Map<string, { token: string; at: number }>();
  private readonly now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }
  name = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("base64url");
  get(name: string): string | null {
    const hit = this.map.get(name);
    return hit && this.now() - hit.at < TOKEN_TTL_MS && this.now() >= hit.at ? hit.token : null;
  }
  set(name: string, token: string) {
    this.map.delete(name);
    if (this.map.size >= MAX_TOKENS) this.map.delete(this.map.keys().next().value!);
    this.map.set(name, { token, at: this.now() });
  }
  drop = (name: string) => void this.map.delete(name);
}

export class SimplyBookClient {
  private seq = 1;
  private readonly api: string;
  private readonly fetchImpl: FetchLike;
  private readonly cred: Credentials;
  private readonly tokens: TokenCache;
  constructor(api: string, fetchImpl: FetchLike, cred: Credentials, tokens: TokenCache) {
    this.api = api;
    this.fetchImpl = fetchImpl;
    this.cred = cred;
    this.tokens = tokens;
  }

  /** One JSON-RPC call. The result, an RpcError (SimplyBook.me said no), or an AdapterError (nobody knows). */
  private async rpc(path: string, method: string, params: unknown[], headers: Record<string, string>, write: boolean): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-company-login": this.cred.login, ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: this.seq++ }),
        signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
        // Never followed: the business's key and tokens must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "SimplyBook.me did not answer in time.");
    }
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "SimplyBook.me's rate limit was reached; try again shortly.", 60);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `SimplyBook.me answered ${res.status}.`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "SimplyBook.me's answer was not JSON.");
    }
    if (!record(body)) throw broken("answer");
    if (record(body.error)) {
      const code = Number(body.error.code);
      throw new RpcError(Number.isInteger(code) ? code : 0);
    }
    if (!("result" in body)) throw broken("answer");
    return body.result;
  }

  /** A token from the login service. A refusal means the credentials are wrong, for good. */
  private async token(kind: "public" | "admin", fresh: boolean): Promise<string> {
    const user = this.cred.user;
    if (kind === "admin" && !user) throw new Error("No admin credentials.");
    const name = kind === "public" ? this.tokens.name("public", this.cred.login, this.cred.key) : this.tokens.name("admin", this.cred.login, user!.login, user!.key);
    if (!fresh) {
      const hit = this.tokens.get(name);
      if (hit) return hit;
    }
    let t: unknown;
    try {
      t = kind === "public" ? await this.rpc("/login", "getToken", [this.cred.login, this.cred.key], {}, false) : await this.rpc("/login", "getUserToken", [this.cred.login, user!.login, user!.key], {}, false);
    } catch (e) {
      if (e instanceof RpcError) {
        this.tokens.drop(name);
        throw new AdapterError("unauthorized", kind === "public" ? "SimplyBook.me refused the saved company login and API key; connect the account again." : "SimplyBook.me refused the saved user login and API User Key; connect the account again.");
      }
      throw e;
    }
    if (typeof t !== "string" || !/^[\x21-\x7e]{8,512}$/.test(t)) throw broken("token");
    this.tokens.set(name, t);
    return t;
  }

  /** A call to the public (or admin) service with a token; an "Access denied" token is renewed once. */
  private async call(kind: "public" | "admin", method: string, params: unknown[], write = false): Promise<unknown> {
    const path = kind === "public" ? "" : "/admin/";
    const header = kind === "public" ? "x-token" : "x-user-token";
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(kind, attempt > 0);
      try {
        return await this.rpc(path || "/", method, params, { [header]: token }, write);
      } catch (e) {
        if (e instanceof RpcError && e.code === ACCESS_DENIED && attempt === 0) continue;
        if (e instanceof RpcError && e.code === ACCESS_DENIED) throw new AdapterError("unauthorized", "SimplyBook.me denied access with the saved credentials; connect the account again.");
        throw e;
      }
    }
  }

  /** Checks the credentials: a public token, and an admin one when a user was given. */
  async check(): Promise<void> {
    await this.token("public", true);
    if (this.cred.user) await this.token("admin", true);
  }

  /** getCompanyInfo: the company's name, address and time zone (written "Europe London" in the documented example). */
  async company(): Promise<SbCompany> {
    const r = await this.call("public", "getCompanyInfo", []);
    if (!record(r) || typeof r.name !== "string" || typeof r.timezone !== "string") throw broken("company");
    const text = (k: string) => (typeof r[k] === "string" ? (r[k] as string) : undefined);
    return { login: text("login") ?? this.cred.login, name: r.name, timezone: r.timezone, address1: text("address1"), address2: text("address2"), city: text("city"), country_id: text("country_id"), phone: text("phone"), web: text("web") ?? null };
  }

  /** getEventList(isVisibleOnly = true, asArray = false, handleClasses = -1): the services, classes left out. */
  async events(): Promise<SbEvent[]> {
    const r = await this.call("public", "getEventList", [true, false, -1]);
    if (!record(r) && !Array.isArray(r)) throw broken("list of services");
    return itemsOf(r)
      .filter((e): e is Record<string, unknown> => record(e) && idText(e.id) !== null && typeof e.name === "string")
      .map((e) => ({ ...(e as unknown as SbEvent), id: idText(e.id)! }));
  }

  /** getUnitList(isVisibleOnly = true): the performers (staff, rooms...). */
  async units(): Promise<SbUnit[]> {
    const r = await this.call("public", "getUnitList", [true]);
    if (!record(r) && !Array.isArray(r)) throw broken("list of performers");
    return itemsOf(r)
      .filter((u): u is Record<string, unknown> => record(u) && idText(u.id) !== null && typeof u.name === "string")
      .map((u) => ({ ...(u as unknown as SbUnit), id: idText(u.id)! }));
  }

  /** getPluginStatuses(names): which Custom Features are on (`approve_booking`, `paid_events`, `event_field`...). */
  async plugins(names: string[]): Promise<Record<string, boolean>> {
    const r = await this.call("public", "getPluginStatuses", [names]);
    if (!record(r)) throw broken("plugin statuses");
    return Object.fromEntries(names.map((n) => [n, r[n] === true || r[n] === 1 || r[n] === "1"]));
  }

  /** getCompanyParam(key): one company setting, or null when SimplyBook.me does not give it (-32602). */
  async param(key: string): Promise<unknown> {
    try {
      return await this.call("public", "getCompanyParam", [key]);
    } catch (e) {
      if (e instanceof RpcError) return null;
      throw e;
    }
  }

  /**
   * getStartTimeMatrix(from, to, eventId, unitId, count = 1): the open start times per company date, `H:i:s` in the
   * company's time. `unitId` null: any performer (the documented "Any employee" flow).
   */
  async matrix(from: string, to: string, eventId: string, unitId: string | null): Promise<Record<string, string[]>> {
    const r = await this.call("public", "getStartTimeMatrix", [from, to, Number(eventId), unitId === null ? null : Number(unitId), 1]);
    if (Array.isArray(r) && r.length === 0) return {};
    if (!record(r)) throw broken("open times");
    const out: Record<string, string[]> = {};
    for (const [date, times] of Object.entries(r)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw broken("open times");
      if (!Array.isArray(times)) throw broken("open times");
      out[date] = times.filter((t): t is string => typeof t === "string" && /^\d{2}:\d{2}(:\d{2})?$/.test(t));
    }
    return out;
  }

  /** getAvailableUnits(eventId, "Y-m-d H:i:s", count = 1): the performers free at that company time. */
  async availableUnits(eventId: string, dateTime: string): Promise<string[]> {
    const r = await this.call("public", "getAvailableUnits", [Number(eventId), dateTime, 1]);
    return itemsOf(r).map(idText).filter((x): x is string => x !== null);
  }

  /** getAdditionalFields(eventId): the questions the business added to a booking (Additional fields plugin). */
  async fields(eventId: string): Promise<SbField[]> {
    const r = await this.call("public", "getAdditionalFields", [Number(eventId)]);
    return itemsOf(r).filter((f): f is SbField => record(f) && typeof f.name === "string");
  }

  /** book(eventId, unitId, date, time, clientData, additional = {}, count = 1): the "book response" example's form. */
  async book(eventId: string, unitId: string, date: string, time: string, client: { name: string; email: string; phone?: string }): Promise<SbBookResult> {
    const r = await this.call("public", "book", [Number(eventId), Number(unitId), date, time, client, {}, 1], true);
    if (!record(r) || !Array.isArray(r.bookings) || r.bookings.length === 0) throw broken("booking");
    const b = r.bookings[0];
    if (!record(b) || idText(b.id) === null || typeof b.hash !== "string" || !/^[A-Za-z0-9]{8,64}$/.test(b.hash) || typeof b.start_date_time !== "string" || typeof b.end_date_time !== "string") throw broken("booking");
    return { require_confirm: r.require_confirm === true, bookings: [{ ...(b as unknown as SbBooking), id: idText(b.id)! }] };
  }

  /** getBookingDetails(id, md5(id . hash . secret)). RpcError(-32080) when SimplyBook.me has no such booking. */
  async details(id: string, sign: string): Promise<SbDetails> {
    const r = await this.call("public", "getBookingDetails", [Number(id), sign]);
    if (!record(r)) throw broken("booking");
    return r as SbDetails;
  }

  /** rescheduleBook(id, sign, startDate, startTime, endDate, endTime, additional, clientTimeOffset): null when refused. */
  async reschedule(id: string, sign: string, start: { date: string; time: string }, end: { date: string; time: string }): Promise<unknown> {
    return this.call("public", "rescheduleBook", [Number(id), sign, start.date, start.time, end.date, end.time, {}, 0], true);
  }

  /** Admin service cancelBooking(id): true when cancelled. Only with a user's credentials. */
  async cancel(id: string): Promise<boolean> {
    return (await this.call("admin", "cancelBooking", [Number(id)], true)) === true;
  }
}
