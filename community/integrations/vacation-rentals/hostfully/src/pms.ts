/**
 * The client for Hostfully's API v3.3: the one file that is all about the booking system. Each method is one
 * question the adapter asks, and says which page of Hostfully's documentation it comes from
 * (https://dev.hostfully.com/reference/<page>.md, read 2026-12-11).
 *
 *   X-HOSTFULLY-APIKEY: <the agency's API key>                                   (authentication)
 *   GET  /api/v3.3/agencies/{uid}                  { agency: { uid, name, currencyCode } }       (getagency)
 *   GET  /api/v3.3/properties?agencyUid=&_limit=&_cursor=
 *                                                  { properties: [ { uid, name, isActive, businessType,
 *                                                    availability: { maxGuests }, pricing: { currency } } ],
 *                                                    _paging: { _nextCursor } }                  (findbyagencyuid)
 *   GET  /api/v3.3/property-calendar/{uid}?from=&to=
 *                                                  { calendar: { entries: [ { date,
 *                                                    availability: { unavailable, availableForCheckIn,
 *                                                      availableForCheckOut, minimumStayLength, maximumStayLength },
 *                                                    pricing: { currency, value } } ] } }        (findbypropertyuid)
 *   POST /api/v3.3/quotes                          { agencyUid, propertyUid, checkInDate, checkOutDate, guests,
 *                                                    childrenCount }
 *                                                  -> { quote: { totalAmount, currency, includeSecurityDepositInTotal } }
 *                                                                                                (calculatequote)
 *   POST /api/v3.3/leads                           { agencyUid, propertyUid, checkInLocalDate, checkOutLocalDate,
 *                                                    status: "PENDING", guestInformation }  -> { lead: { uid, status } }
 *                                                                                                (createlead)
 *   GET  /api/v3.3/leads/{uid}                     { lead: { uid, status } }                     (findlead)
 *
 * Hostfully's own text says a partner must not build on the agency key (authentication, "Additional notes"): this
 * adapter uses the business's own key, which it may revoke. The README says so.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/**
 * BizPlug waits 8 seconds for a read call and 20 for a booking, and the kit answers 503 a little before that. Give
 * each call to the booking system less than its share.
 */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Hostfully refused the saved API key; connect the account again.";
/** Properties are read in pages of 50, at most two pages: stay/1 takes 50 units. */
const PAGE = 50;
const MAX_PAGES = 2;

export type Account = { name: string; currency: string };
export type Room = { id: string; name: string; sleeps: number; bedrooms?: number; currency?: string };
/** One night of a property, as Hostfully's calendar entry says it. `price` is the nightly price in the major unit. */
export type Night = {
  date: string;
  unavailable: boolean;
  reason?: string;
  /** false: no arrival on this day. */
  checkIn?: boolean;
  /** false: no departure on this day. */
  checkOut?: boolean;
  minStay?: number;
  maxStay?: number;
  price?: { currency: string; value: unknown };
};
/** Hostfully's own total for one stay (`totalAmount`), and whether it says a security deposit is part of it. */
export type Quote = { total: unknown; currency: string; depositIncluded: boolean };
/** A lead as Hostfully shows it: `status` is Hostfully's word (NEW, PENDING, BOOKED, DECLINED, ...). */
export type Lead = { id: string; status: string };
export type NewRequest = {
  property: string;
  from: string;
  to: string;
  adults: number;
  children: number;
  guest: { name: string; email: string; phone?: string };
  note: string;
};

/**
 * The booking system answered and said no (a 4xx): it did nothing. Where src/app.ts knows what a refusal means it
 * says so (a 409 for a lead is "taken since the quote"); one nobody expected is a 503 to BizPlug.
 */
export class Refused extends AdapterError {
  /** The status the booking system answered with. */
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Hostfully refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** The booking system's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Hostfully's rate limit was reached; try again shortly.", retryAfter);
  }
}

const retryAfterOf = (res: Response) => {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 60;
};
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Hostfully's ${what} was not in the documented form.`);

/** Hostfully's API address and how to reach it. */
export type PmsDeps = { api: string; fetch: FetchLike };
/** What a business gave: its agency and that agency's API key (Agency Settings in Hostfully). */
export type Credentials = { agencyUid: string; apiKey: string };

export class PmsClient {
  private readonly deps: PmsDeps;
  private readonly creds: Credentials;
  constructor(deps: PmsDeps, creds: Credentials) {
    this.deps = deps;
    this.creds = creds;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart:
   *   - the answer, as JSON;
   *   - the booking system said no and did nothing: `unauthorized` (401), RateLimited (429), Refused (other 4xx);
   *   - it is not known what the booking system did: no answer in time, a 5xx, an answer that is not JSON.
   */
  private async call(method: "GET" | "POST", path: string, query?: Record<string, string>, body?: unknown): Promise<unknown> {
    const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : "";
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}${qs}`, {
        method,
        headers: { "x-hostfully-apikey": this.creds.apiKey, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Hostfully did not answer in time.");
    }
    // The key cannot be renewed: a refused one is the end of the connection, and BizPlug tells the business.
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Hostfully answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Hostfully's answer was not JSON.");
    }
  }

  /** Whose agency the key opens, and the one currency its prices are in. Docs: getagency. */
  async account(): Promise<Account> {
    const r = await this.call("GET", `/api/v3.3/agencies/${encodeURIComponent(this.creds.agencyUid)}`);
    const a = record(r) && record(r.agency) ? r.agency : null;
    if (!a || typeof a.name !== "string" || typeof a.currencyCode !== "string") throw broken("agency");
    return { name: a.name, currency: a.currencyCode };
  }

  /**
   * The agency's properties that can be offered: active, and not a hotel or a unit type (multi-unit properties
   * are booked by unit, which this adapter does not do). A property that does not say its UID, its name or how many
   * guests it takes is left out. Docs: findbyagencyuid.
   */
  async rooms(): Promise<Room[]> {
    const out: Room[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.call("GET", "/api/v3.3/properties", { agencyUid: this.creds.agencyUid, _limit: String(PAGE), ...(cursor ? { _cursor: cursor } : {}) });
      if (!record(r) || !Array.isArray(r.properties)) throw broken("list of properties");
      for (const p of r.properties) {
        if (!record(p) || typeof p.uid !== "string" || typeof p.name !== "string" || p.isActive === false) continue;
        if (p.businessType === "HOTEL" || p.businessType === "UNIT_TYPE") continue;
        const guests = record(p.availability) ? p.availability.maxGuests : undefined;
        if (!whole(guests) || guests < 1) continue;
        const currency = record(p.pricing) && typeof p.pricing.currency === "string" ? p.pricing.currency : undefined;
        out.push({ id: p.uid, name: p.name, sleeps: guests, ...(whole(p.bedrooms) ? { bedrooms: p.bedrooms } : {}), ...(currency ? { currency } : {}) });
      }
      const next = record(r._paging) && typeof r._paging._nextCursor === "string" && r._paging._nextCursor ? r._paging._nextCursor : undefined;
      if (!next || r.properties.length === 0) break;
      cursor = next;
    }
    return out;
  }

  /** One entry for each date of a property from `from` to `to` (YYYY-MM-DD). Docs: findbypropertyuid. */
  async calendar(propertyUid: string, from: string, to: string): Promise<Night[]> {
    const r = await this.call("GET", `/api/v3.3/property-calendar/${encodeURIComponent(propertyUid)}`, { from, to });
    const entries = record(r) && record(r.calendar) ? r.calendar.entries : undefined;
    if (!Array.isArray(entries)) throw broken("calendar");
    const out: Night[] = [];
    for (const e of entries) {
      if (!record(e) || typeof e.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e.date) || !record(e.availability) || typeof e.availability.unavailable !== "boolean") continue;
      const a = e.availability;
      const p = record(e.pricing) && typeof e.pricing.currency === "string" ? { currency: e.pricing.currency, value: e.pricing.value } : undefined;
      out.push({
        date: e.date,
        unavailable: a.unavailable,
        ...(typeof a.unavailabilityReason === "string" ? { reason: a.unavailabilityReason } : {}),
        ...(typeof a.availableForCheckIn === "boolean" ? { checkIn: a.availableForCheckIn } : {}),
        ...(typeof a.availableForCheckOut === "boolean" ? { checkOut: a.availableForCheckOut } : {}),
        ...(whole(a.minimumStayLength) ? { minStay: a.minimumStayLength } : {}),
        ...(whole(a.maximumStayLength) ? { maxStay: a.maximumStayLength } : {}),
        ...(p ? { price: p } : {}),
      });
    }
    return out;
  }

  /**
   * What a stay costs in all, as Hostfully itself counts it: `quote.totalAmount`. The adapter never adds up a price
   * of its own. `guests` is everyone, `childrenCount` the children among them. Docs: calculatequote.
   */
  async quote(propertyUid: string, stay: { check_in: string; check_out: string; adults: number; children: number }): Promise<Quote> {
    const r = await this.call("POST", "/api/v3.3/quotes", undefined, {
      agencyUid: this.creds.agencyUid,
      propertyUid,
      checkInDate: stay.check_in,
      checkOutDate: stay.check_out,
      guests: stay.adults + stay.children,
      ...(stay.children > 0 ? { childrenCount: stay.children } : {}),
    });
    const q = record(r) && record(r.quote) ? r.quote : null;
    if (!q || typeof q.currency !== "string" || q.totalAmount === undefined) throw broken("quote");
    return { total: q.totalAmount, currency: q.currency, depositIncluded: q.includeSecurityDepositInTotal === true };
  }

  /**
   * A booking request for the host to accept or decline: a lead with status PENDING (docs: leads-flow, where a
   * BOOKING_REQUEST "can be accepted or declined by the property manager"; createlead). Hostfully's guest fields have
   * one name part for each of first and last name. Nothing is paid.
   */
  async request(input: NewRequest): Promise<Lead> {
    const words = input.guest.name.trim().split(/\s+/);
    const last = words.pop() ?? "";
    const r = await this.call("POST", "/api/v3.3/leads", undefined, {
      agencyUid: this.creds.agencyUid,
      propertyUid: input.property,
      checkInLocalDate: input.from,
      checkOutLocalDate: input.to,
      status: "PENDING",
      guestInformation: {
        ...(words.length ? { firstName: words.join(" ") } : {}),
        lastName: last,
        email: input.guest.email,
        ...(input.guest.phone ? { phoneNumber: input.guest.phone } : {}),
        adultCount: input.adults,
        childrenCount: input.children,
      },
      notes: input.note,
    });
    return this.leadOf(r);
  }

  /** Where a lead stands. Docs: findlead. */
  async lead(uid: string): Promise<Lead> {
    return this.leadOf(await this.call("GET", `/api/v3.3/leads/${encodeURIComponent(uid)}`));
  }

  /** A lead as documented: an id that is safe in an address and fits a booking id, and a status. */
  private leadOf(r: unknown): Lead {
    const l = record(r) && record(r.lead) ? r.lead : null;
    if (!l || typeof l.uid !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(l.uid) || typeof l.status !== "string") throw broken("lead");
    return { id: l.uid, status: l.status };
  }
}
