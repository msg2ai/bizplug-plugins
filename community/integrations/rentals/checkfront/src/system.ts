/**
 * A client for Checkfront's API 3.0 (https://api.checkfront.com), one per connection. Every method is one call, and
 * says which page of the documentation it follows. What the docs do not show is marked UNVERIFIED (README: What is
 * verified, and what is not).
 *
 *   base         https://<company>.checkfront.com/api/3.0 (the PHP SDK builds `https://{host}/api/{version}`;
 *                Request Formatting shows `Host: your-company.checkfront.com`, `GET /api/3.0/...`)
 *   auth         a token pair from Manage > Developer > New Application: the API key as HTTP Basic user name, the
 *                API secret as its password (Connecting to the API: Authenticating with Token Pairs)
 *   input        GET parameters in the query string; POST bodies `application/x-www-form-urlencoded`
 *                (Request Formatting)
 *   answers      JSON with `version`, `host_id`, `name`, `locale`, and `request.status` "OK" on success (Response
 *                Formatting); an error carries `request.status` other than OK and `request.error.details` (the PHP
 *                SDK's cart example: UNVERIFIED in the reference pages)
 *   moved hosts  an account moved to bookingplatform.app answers 301 with a `location` (Redirects to new Domain);
 *                never followed here: the business reconnects with the new address
 *   rate limit   429 with `Retry-After` (Getting Started: Rate Limits)
 *
 *   GET  /company                                   company: name, timezone, currency_id, address, city, postal_zip, country_id, phone
 *   GET  /booking/form                              booking_form_ui: the booking form's fields and which are required
 *   GET  /item                                      items, unrated: the enabled inventory
 *   GET  /item?item_id=..&start_date=..&param[..]   items, rated: rate.status, rate.available, rate.slip
 *   GET  /item/{id}?start_date=..&end_date=..       item, rated (SLIP)
 *   POST /booking/session  slip=<SLIP>              booking.session: id, sub_total, tax_total, tax_inc_total, discount, total, item{}
 *   POST /booking/session/end  session_id           closes the session (releases what it held)
 *   POST /booking/create  session_id, form[...]     the booking (response body UNVERIFIED: see bookingRef)
 *   GET  /booking/index?customer_email=&item_id=&created_date=>T   booking/index: booking_id, code, status_id, ...
 *   GET  /booking/{code}                            booking (fields beyond booking/index's UNVERIFIED)
 *   POST /booking/{code}/update?status_id=STOP      status change (default statuses PEND, HOLD, PART, PAID, WAIT, STOP, VOID)
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a booking: a quote makes three calls, a booking up to six. */
const READ_TIMEOUT_MS = 2_500;
const WRITE_TIMEOUT_MS = 4_000;

/** Checkfront refused the call (a 4xx other than 401/403/429, or `request.status` not OK): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly details: string;
  constructor(answered: number, details = "") {
    super("upstream_unavailable", `Checkfront refused the request (${answered}${details ? `: ${details.slice(0, 120)}` : ""}).`);
    this.answered = answered;
    this.details = details;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Checkfront's ${what} was not in the documented form.`);
const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export type CfCompany = { name: string; timezone: string; currency: string; address?: string; city?: string; postal_zip?: string; country_id?: string; phone?: string };
export type CfImage = { url?: string; url_medium?: string; src?: string; path?: string };
export type CfItem = { item_id: string; name: string; unit: string; stock: number; unlimited: boolean; status?: string; type?: string; summary?: string; category?: string; image: CfImage[] };
export type CfRate = { status: string; available: number | null; slip: string | null };
export type CfSessionLine = { item_id: string; name: string; qty: number; item_total: unknown; opt?: string };
export type CfSession = { id: string; sub_total: unknown; tax_total: unknown; tax_inc_total: unknown; discount: unknown; total: unknown; lines: CfSessionLine[] };
export type CfBooking = { code: string; status_id: string; start_date?: number; end_date?: number; customer_email?: string; created_date?: number };
export type CfFormField = { id: string; label: string; staffRequired: boolean };
/** The dates (YYYYMMDD) and, for hourly items, the local times of a rated query. */
export type Rated = { start_date: string; end_date: string; start_time?: string; end_time?: string };

export class CheckfrontClient {
  private readonly api: string;
  private readonly auth: string;
  private readonly fetchImpl: FetchLike;

  constructor(host: string, key: string, secret: string, fetchImpl: FetchLike) {
    this.api = `https://${host}/api/3.0`;
    this.auth = `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;
    this.fetchImpl = fetchImpl;
  }

  private async call(method: "GET" | "POST", path: string, query: URLSearchParams | null, form?: URLSearchParams): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}${query && [...query].length ? `?${query}` : ""}`, {
        method,
        headers: { authorization: this.auth, accept: "application/json", ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
        ...(form ? { body: form.toString() } : {}),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key pair must not travel to another address on its own.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Checkfront did not answer in time.");
    }
    if (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) {
      const to = (() => { try { return new URL(res.headers.get("location") ?? "").host; } catch { return ""; } })();
      throw new AdapterError("upstream_unavailable", `This Checkfront account answers at another address${to ? ` (${to})` : ""}: connect it again with that address.`);
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", "Checkfront refused the saved API key and secret; make a new pair in Manage > Developer and connect again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Checkfront's rate limit was reached; try again shortly.", Number(res.headers.get("retry-after")) || 30);
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const req = record(body) && record(body.request) ? body.request : null;
    const details = req && record(req.error) ? text(req.error.details) || text(req.error.title) : record(body) ? text(body.error) : "";
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status, details);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Checkfront answered ${res.status}.`);
    if (!record(body)) throw broken("answer");
    if (req && typeof req.status === "string" && req.status !== "OK" && req.status !== "") throw new Refused(res.status, details || req.status);
    return body;
  }

  /** company (Reference: company). */
  async company(): Promise<CfCompany> {
    const r = await this.call("GET", "/company", null);
    const c = r.company;
    if (!record(c) || typeof c.name !== "string" || typeof c.timezone !== "string") throw broken("company");
    const locale = record(r.locale) ? r.locale : {};
    const opt = (k: string) => (typeof c[k] === "string" && (c[k] as string).trim() ? { [k]: (c[k] as string).trim() } : {});
    return { name: c.name, timezone: c.timezone, currency: (text(c.currency_id) || text(locale.currency)).toUpperCase(), ...opt("address"), ...opt("city"), ...opt("postal_zip"), ...opt("country_id"), ...opt("phone") };
  }

  /** booking/form: each field with whether staff must fill it in (`define.layout.staff.required`), booking policy fields included. */
  async form(): Promise<CfFormField[]> {
    const r = await this.call("GET", "/booking/form", null);
    const ui = r.booking_form_ui;
    if (!record(ui)) throw broken("booking form");
    const out: CfFormField[] = [];
    const read = (id: string, f: unknown) => {
      if (!record(f) || !record(f.define)) return;
      const layout = record(f.define.layout) ? f.define.layout : {};
      const staff = record(layout.staff) ? layout.staff : null;
      out.push({ id, label: text(layout.lbl) || id, staffRequired: staff ? Number(staff.required) === 1 : Number(f.define.required) === 1 });
    };
    for (const [id, f] of Object.entries(ui)) {
      if (id === "booking_policy" && record(f) && record(f.fields)) for (const [pid, pf] of Object.entries(f.fields)) read(pid, pf);
      else read(id, f);
    }
    return out;
  }

  /** item, unrated (Reference: item, "Unrated Response"); the list answers `items` keyed by id (PHP SDK cart example). */
  async items(): Promise<CfItem[]> {
    const r = await this.call("GET", "/item", null);
    return this.itemsOf(r).map(([x]) => x);
  }

  /** item, rated, for several items at once: each item's rate (Reference: item, query parameters `item_id`, `param`). */
  async rates(ids: string[], when: Rated, params: Record<string, number>): Promise<Map<string, CfRate>> {
    const q = this.ratedQuery(when, params);
    q.set("item_id", ids.join(","));
    const r = await this.call("GET", "/item", q);
    return new Map(this.itemsOf(r).map(([x, rate]) => [x.item_id, rate ?? { status: "", available: null, slip: null }]));
  }

  /** item/{id}, rated: its rate and the SLIP to book it (Reference: item, "Rated Response"). */
  async rate(id: string, when: Rated, params: Record<string, number>): Promise<CfRate | null> {
    const r = await this.call("GET", `/item/${encodeURIComponent(id)}`, this.ratedQuery(when, params));
    return record(r.item) ? this.rateOf(r.item.rate) : null;
  }

  /** booking/session with one SLIP: Checkfront's own totals for it (Reference: booking/session). */
  async session(slip: string): Promise<CfSession> {
    const r = await this.call("POST", "/booking/session", null, new URLSearchParams({ "slip[]": slip }));
    const s = record(r.booking) && record(r.booking.session) ? r.booking.session : null;
    if (!s || typeof s.id !== "string" || !s.id) throw broken("booking session");
    const lines = record(s.item)
      ? Object.values(s.item).filter(record).map((l) => ({ item_id: text(l.item_id), name: text(l.name), qty: Number(record(l.rate) ? l.rate.qty : NaN), item_total: record(l.rate) ? l.rate.item_total : undefined, ...(typeof l.opt === "string" ? { opt: l.opt } : {}) }))
      : [];
    return { id: s.id, sub_total: s.sub_total, tax_total: s.tax_total, tax_inc_total: s.tax_inc_total, discount: s.discount, total: s.total, lines };
  }

  /** booking/session/end: the session is closed and what it held let go. Failing here leaves only a session that expires. */
  async endSession(id: string): Promise<void> {
    await this.call("POST", "/booking/session/end", null, new URLSearchParams({ session_id: id })).catch(() => undefined);
  }

  /** booking/create from a session with the customer's form fields. Answers the new booking's code (bookingRef). */
  async create(sessionId: string, form: Record<string, string>): Promise<string> {
    const body = new URLSearchParams({ session_id: sessionId });
    for (const [k, v] of Object.entries(form)) body.set(`form[${k}]`, v);
    const r = await this.call("POST", "/booking/create", null, body);
    const code = bookingRef(r);
    if (!code) throw broken("new booking");
    return code;
  }

  /** booking/index: bookings for an email and an item made after `since` (unix seconds; `>` prefix per the docs). */
  async find(q: { email: string; itemId: string; since: number }): Promise<CfBooking[]> {
    const r = await this.call("GET", "/booking/index", new URLSearchParams({ customer_email: q.email, item_id: q.itemId, created_date: `>${q.since}` }));
    const list = r["booking/index"];
    if (Array.isArray(list) && !list.length) return [];
    if (!record(list)) throw broken("list of bookings");
    return Object.values(list).map((b) => this.bookingOf(b)).filter((b): b is CfBooking => b !== null);
  }

  /** booking/{code}; null when Checkfront knows no such booking (404). */
  async booking(code: string): Promise<CfBooking | null> {
    try {
      const r = await this.call("GET", `/booking/${encodeURIComponent(code)}`, null);
      const b = this.bookingOf(r.booking);
      if (!b) throw broken("booking");
      return b;
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) return null;
      throw e;
    }
  }

  /** booking/{code}/update with a status (STOP: cancelled); notifications as the account's default (false). */
  async setStatus(code: string, status: string): Promise<void> {
    await this.call("POST", `/booking/${encodeURIComponent(code)}/update`, new URLSearchParams({ status_id: status }), new URLSearchParams({ status_id: status }));
  }

  /** booking/{code}/note: a note on the booking, up to 3,000 characters. */
  async note(code: string, body: string): Promise<void> {
    await this.call("POST", `/booking/${encodeURIComponent(code)}/note`, null, new URLSearchParams({ body: body.slice(0, 3000) }));
  }

  private ratedQuery(when: Rated, params: Record<string, number>): URLSearchParams {
    const q = new URLSearchParams({ start_date: when.start_date, end_date: when.end_date, ...(when.start_time ? { start_time: when.start_time } : {}), ...(when.end_time ? { end_time: when.end_time } : {}) });
    for (const [k, v] of Object.entries(params)) q.set(`param[${k}]`, String(v));
    return q;
  }

  private rateOf(v: unknown): CfRate | null {
    if (!record(v)) return null;
    return { status: text(v.status), available: Number.isInteger(v.available) ? (v.available as number) : null, slip: typeof v.slip === "string" && v.slip ? v.slip : null };
  }

  /** `items` keyed by id (or `item` for one): only items with an id, a name, a unit and a stock. */
  private itemsOf(r: Record<string, unknown>): [CfItem, CfRate | null][] {
    const raw = record(r.items) ? Object.values(r.items) : Array.isArray(r.items) ? r.items : record(r.item) ? [r.item] : null;
    if (!raw) throw broken("list of items");
    const out: [CfItem, CfRate | null][] = [];
    for (const x of raw) {
      if (!record(x) || !text(x.item_id) || typeof x.name !== "string" || typeof x.unit !== "string" || !Number.isInteger(x.stock)) continue;
      const image = record(x.image) ? Object.values(x.image).filter(record).map((i) => ({ url: text(i.url), url_medium: text(i.url_medium), src: text(i.src), path: text(i.path) })) : [];
      out.push([{ item_id: text(x.item_id), name: x.name, unit: x.unit, stock: x.stock as number, unlimited: Number(x.unlimited) === 1, ...(typeof x.status === "string" ? { status: x.status } : {}), ...(typeof x.type === "string" ? { type: x.type } : {}), ...(typeof x.summary === "string" ? { summary: x.summary } : {}), ...(typeof x.category === "string" ? { category: x.category } : {}), image }, this.rateOf(x.rate)]);
    }
    return out;
  }

  private bookingOf(v: unknown): CfBooking | null {
    if (!record(v)) return null;
    const code = text(v.code) || text(v.id);
    if (!/^[A-Za-z0-9-]{1,40}$/.test(code) || typeof v.status_id !== "string") return null;
    const unix = (k: string) => (Number.isInteger(Number(v[k])) && Number(v[k]) > 0 ? { [k]: Number(v[k]) } : {});
    return { code, status_id: v.status_id, ...unix("start_date"), ...unix("end_date"), ...unix("created_date"), ...(typeof v.customer_email === "string" ? { customer_email: v.customer_email } : {}) };
  }
}

/**
 * The new booking's code in booking/create's answer. The reference pages show no example answer: the PHP SDK reads
 * `request.status` and `request.data.url`. This reads, in order, `booking.code`, `booking.id`, `request.data.code`,
 * `request.data.booking_id` (UNVERIFIED: README).
 */
export function bookingRef(r: Record<string, unknown>): string | null {
  const b = record(r.booking) ? r.booking : {};
  const d = record(r.request) && record(r.request.data) ? r.request.data : {};
  for (const v of [b.code, b.id, d.code, d.booking_id]) if ((typeof v === "string" || typeof v === "number") && /^[A-Za-z0-9-]{1,40}$/.test(String(v))) return String(v);
  return null;
}
