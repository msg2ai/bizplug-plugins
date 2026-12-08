/**
 * The client for OwnerRez's API v2 (https://api.ownerrez.com/help/v2, its OpenAPI document
 * https://api.ownerrez.com/openapi/v2.json and https://api.ownerrez.com/llms.txt, read 8 December 2026; the facts
 * are in docs/ownerrez-api-facts.md). The one file that is all about OwnerRez.
 *
 *   GET  /v2/properties?active=true&limit=100          { items: [Property], next_page_url }
 *   GET  /v2/calendar/{property_id}?from=&to=          { property_id, currency_code, days: [Night] }
 *   POST /v2/quotes  { property_id, arrival, departure, adults, children, test: true }
 *                                                      { charges: [ { type, description, amount } ] }
 *
 * Every call carries Accept and Content-Type application/json and a User-Agent (a call without one is refused).
 * Amounts are JSON decimals in the property's currency, with two decimals whatever the currency; an amount of zero
 * is left out. An error is { messages[], code, status, status_code }: `code` is stable, `messages` is prose and may
 * name a guest, so only the code is ever read.
 *
 * Authentication. Today a personal access token (`pt_...`), sent as HTTP Basic with the account's email as the user
 * name. OwnerRez means it for an account's own use and lets one address use the tokens of two accounts in 24 hours,
 * so an adapter that serves many businesses needs OwnerRez's OAuth (a bearer `at_...` token for 30 days, renewed
 * with a refresh token, for a registered app). `Auth` is a union so that `{ kind: "oauth" }` can be added beside
 * `pat` without changing a reader: only `authorization` and the renewal are different.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/**
 * BizPlug waits 8 seconds for a read call, and the kit answers 503 at 7.5. A quote may make three calls in a row
 * (the account's properties, the calendar, the price).
 */
const READ_TIMEOUT_MS = 2_400;
/** Pages of 100 properties: an account with more than this many active ones offers its first. */
const MAX_PAGES = 5;
const RECONNECT = "OwnerRez refused this email and personal access token; connect the account again.";

/** How the adapter signs in to one OwnerRez account. */
export type Auth = { kind: "pat"; email: string; token: string };

/** The Authorization header of a call. A personal access token is HTTP Basic: the account's email, then the token. */
export const authorization = (auth: Auth) => `Basic ${Buffer.from(`${auth.email}:${auth.token}`, "utf8").toString("base64")}`;

/** OwnerRez answered and said no (a 4xx): it did nothing. `code` is OwnerRez's own stable code, never its prose. */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly reason: string;
  constructor(answered: number, reason = "") {
    super("upstream_unavailable", `OwnerRez refused the request (${answered}${reason ? ` ${reason}` : ""}).`);
    this.answered = answered;
    this.reason = reason;
  }
}

/** OwnerRez's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "OwnerRez's rate limit was reached; try again shortly.", retryAfter);
  }
}

/** OwnerRez does not take this email and token (401). */
export class CredentialsRefused extends AdapterError {
  constructor() {
    super("unauthorized", RECONNECT);
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `OwnerRez's ${what} was not in the documented form.`);
const whole = (v: unknown, min: number) => (Number.isInteger(v) && (v as number) >= min ? (v as number) : undefined);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Seconds to wait after a 429: `Retry-After`, in seconds. */
function retryAfterOf(res: Response): number {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 30;
}

/** A property (PropertyViewModel), as far as stay/1 needs it. */
export type OwnerRezProperty = {
  id: number;
  /** `external_name`, the name guests see; else `name`, the internal one. */
  name: string;
  maxGuests: number;
  currency: string;
  bedrooms?: number;
  bathrooms?: number;
  /** hh:mm, the property's local time. */
  checkIn?: string;
  checkOut?: string;
  /** `public_url`: the property's public website. */
  publicUrl?: string;
};

/** One night of a property's calendar (CalendarDayModel): the date through the following morning. */
export type OwnerRezNight = {
  date: string;
  /** available, booked, blocked, gap or unavailable; anything but `available` cannot be sold. */
  status: string;
  /** `rate.amount`: rent plus adjusters for a one-night direct booking made today, without surcharges or tax. */
  amount?: unknown;
  minNights?: number;
  maxNights?: number;
  arrivalDisallowed: boolean;
  departureDisallowed: boolean;
  stayDisallowed: boolean;
};

export type OwnerRezCalendar = { currency: string; nights: OwnerRezNight[] };

/** A line of a quote (QuoteChargeModel). `type`: rent, surcharge, tax, tax_other, surcharge_other. */
export type OwnerRezCharge = { type: string; description: string; amount: unknown };

export type OwnerRezDeps = { api: string; userAgent: string; fetch: FetchLike; now: () => number };

/** One connection's calls. */
export class OwnerRezClient {
  private readonly deps: OwnerRezDeps;
  private readonly auth: Auth;
  constructor(deps: OwnerRezDeps, auth: Auth) {
    this.deps = deps;
    this.auth = auth;
  }

  /**
   * One call. It ends in one of three ways, kept apart:
   *   - the answer;
   *   - OwnerRez said no and did nothing: `unauthorized` (401), RateLimited (429), Refused (any other 4xx);
   *   - it is not known what OwnerRez did: no answer in time, a 5xx, an answer that is not JSON.
   */
  private async call(method: "GET" | "POST", pathAndQuery: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${pathAndQuery}`, {
        method,
        headers: { authorization: authorization(this.auth), accept: "application/json", "content-type": "application/json", "user-agent": this.deps.userAgent },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        // Never followed: the email and token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "OwnerRez did not answer in time.");
    }
    if (res.status === 401) throw new CredentialsRefused();
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) {
      // Only the code, and only when it looks like one: the messages are OwnerRez's prose.
      const e = (await res.json().catch(() => null)) as unknown;
      throw new Refused(res.status, record(e) && typeof e.code === "string" && /^[a-z_]{1,40}$/.test(e.code) ? e.code : "");
    }
    if (!res.ok) throw new AdapterError("upstream_unavailable", `OwnerRez answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "OwnerRez's answer was not JSON.");
    }
  }

  /** The next page's path and query, only when it is on OwnerRez's own API address: the call carries the token. */
  private nextPage(next: unknown): string | null {
    if (typeof next !== "string" || !next) return null;
    try {
      const u = new URL(next, this.deps.api);
      return u.origin === new URL(this.deps.api).origin && u.pathname === "/v2/properties" ? `${u.pathname}${u.search}` : null;
    } catch {
      return null;
    }
  }

  /**
   * The account's active properties, at most 500. Pages are followed by `next_page_url` exactly as OwnerRez gives
   * it, never by `offset` (refused above 0 from 5 January 2027). A property without an id, a name or a number of
   * guests is left out, and so is one that is snoozed.
   */
  async properties(): Promise<OwnerRezProperty[]> {
    const out: OwnerRezProperty[] = [];
    let path: string | null = "/v2/properties?active=true&limit=100";
    for (let page = 0; path && page < MAX_PAGES; page++) {
      const r = await this.call("GET", path);
      if (!record(r) || (r.items !== undefined && !Array.isArray(r.items))) throw broken("list of properties");
      for (const p of (r.items as unknown[] | undefined) ?? []) {
        if (!record(p) || !Number.isSafeInteger(p.id) || (p.id as number) <= 0 || p.active === false || p.is_snoozed === true) continue;
        const name = typeof p.external_name === "string" && p.external_name.trim() ? p.external_name : p.name;
        const maxGuests = whole(p.max_guests, 1);
        if (typeof name !== "string" || !name.trim() || maxGuests === undefined) continue;
        out.push({
          id: p.id as number,
          name,
          maxGuests,
          currency: typeof p.currency_code === "string" ? p.currency_code.trim().toUpperCase() : "",
          ...(whole(p.bedrooms, 0) !== undefined ? { bedrooms: whole(p.bedrooms, 0) } : {}),
          ...(whole(p.bathrooms, 0) !== undefined ? { bathrooms: whole(p.bathrooms, 0) } : {}),
          ...(typeof p.check_in === "string" && HHMM.test(p.check_in) ? { checkIn: p.check_in } : {}),
          ...(typeof p.check_out === "string" && HHMM.test(p.check_out) ? { checkOut: p.check_out } : {}),
          ...(typeof p.public_url === "string" && p.public_url.trim() ? { publicUrl: p.public_url.trim() } : {}),
        });
      }
      path = this.nextPage(r.next_page_url);
    }
    return out;
  }

  /**
   * A property's nights from `from` to `to`, both included (property-local dates). OwnerRez leaves out a night it
   * has no data for (past the booking window, before its history) and leaves `days` out when it has none.
   */
  async calendar(propertyId: number, from: string, to: string): Promise<OwnerRezCalendar> {
    const r = await this.call("GET", `/v2/calendar/${propertyId}?${new URLSearchParams({ from, to })}`);
    if (!record(r) || r.property_id !== propertyId || typeof r.currency_code !== "string" || (r.days !== undefined && !Array.isArray(r.days))) throw broken("calendar");
    const nights: OwnerRezNight[] = [];
    for (const d of (r.days as unknown[] | undefined) ?? []) {
      if (!record(d) || typeof d.date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(d.date)) continue;
      const rules = record(d.rules) ? d.rules : {};
      nights.push({
        date: d.date.slice(0, 10),
        status: typeof d.status === "string" ? d.status : "unavailable",
        ...(record(d.rate) && d.rate.amount !== undefined ? { amount: d.rate.amount } : {}),
        ...(whole(rules.min_nights, 1) !== undefined ? { minNights: whole(rules.min_nights, 1) } : {}),
        ...(whole(rules.max_nights, 1) !== undefined ? { maxNights: whole(rules.max_nights, 1) } : {}),
        arrivalDisallowed: rules.is_arrival_disallowed === true,
        departureDisallowed: rules.is_departure_disallowed === true,
        stayDisallowed: rules.is_stay_disallowed === true,
      });
    }
    return { currency: r.currency_code.trim().toUpperCase(), nights };
  }

  /**
   * OwnerRez's own price for one exact stay: a test quote, which is priced and checked against the property's rules
   * and never saved, so no guest and no quote is made in the account (without `test`, OwnerRez asks for a guest).
   * The answer has no total: it is the charges.
   */
  async quote(propertyId: number, stay: { check_in: string; check_out: string; adults: number; children: number }): Promise<OwnerRezCharge[]> {
    const r = await this.call("POST", "/v2/quotes", { property_id: propertyId, arrival: stay.check_in, departure: stay.check_out, adults: stay.adults, children: stay.children, test: true });
    if (!record(r) || !Array.isArray(r.charges)) throw broken("quote");
    // A test quote is for the stay asked: one that says otherwise is not passed on.
    if ((r.property_id !== undefined && r.property_id !== propertyId) || (typeof r.arrival === "string" && r.arrival.slice(0, 10) !== stay.check_in) || (typeof r.departure === "string" && r.departure.slice(0, 10) !== stay.check_out)) throw broken("quote");
    return r.charges.map((c) => {
      if (!record(c) || typeof c.type !== "string") throw broken("quote");
      // An amount of zero is left out by OwnerRez.
      return { type: c.type, description: typeof c.description === "string" ? c.description : "", amount: c.amount === undefined ? 0 : c.amount };
    });
  }
}
