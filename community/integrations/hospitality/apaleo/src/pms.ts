/**
 * The client for Apaleo's API (https://apaleo.dev, the OpenAPI files at https://api.apaleo.com/swagger), and the
 * keeping of its access tokens. The one file that is all about Apaleo. The calls it makes, with the page each is
 * taken from; a [?] is not confirmed by the documentation (README: Not verified against a live Apaleo account):
 *
 *   POST https://identity.apaleo.com/connect/token                          apaleo.dev/guides/oauth-connection/simple-client.html
 *        Authorization: Basic base64(clientId:clientSecret), form grant_type=client_credentials, no scope
 *        -> { access_token, expires_in: 3600, token_type: "Bearer", scope }
 *   Every call below: Authorization: Bearer <access token>, on https://api.apaleo.com
 *   GET /inventory/v1/properties                  { properties: [ { id, code, name, timeZone, currencyCode, status, isArchived } ], count }
 *   GET /inventory/v1/properties/{id}             one property
 *   GET /inventory/v1/unit-groups?propertyId=&unitGroupTypes=BedRoom
 *                                                 { unitGroups: [ { id, code, name, description, maxPersons, type } ], count }
 *   GET /rateplan/v1/rate-plans?propertyId=&ratePlanCodes=&channelCodes=Ibe
 *                                                 { ratePlans: [ { id, code, unitGroup: { id }, isBookable, channelCodes, promoCodes,
 *                                                   companies, timeSliceDefinition: { template, checkInTime, checkOutTime } } ], count }
 *   GET /rateplan/v1/rate-plans/{id}/rates?from=&to=
 *                                                 { rates: [ { from, to, price: { amount, currency }, restrictions: { minLengthOfStay,
 *                                                   maxLengthOfStay, closed, closedOnArrival, closedOnDeparture } } ], count }
 *   GET /availability/v1/unit-groups?propertyId=&from=&to=&unitGroupIds=
 *                                                 { timeSlices: [ { from, to, unitGroups: [ { unitGroup: { id }, sellableCount } ] } ], count }
 *   GET /booking/v1/offers?propertyId=&arrival=&departure=&adults=&unitGroupIds=&channelCode=Ibe&includeUnavailable=true
 *                                                 { property, offers: [ { unitGroup, ratePlan, totalGrossAmount: { amount, currency },
 *                                                   timeSlices, fees, cityTaxes, services, validationMessages } ] }
 *
 * Every call here is a read: this adapter never calls POST /booking/v1/bookings, or any other write (README: Not
 * built, and why). A list with nothing in it, and an offers call with nothing to offer, answer 204 with no body
 * (the OpenAPI files say so for each). Amounts are JSON numbers in the property's currency, major unit (offers,
 * rates). A 429 carries Retry-After in seconds (apaleo.dev/guides/api/rate-limiting.html); a 401 is read as an access
 * token that ended or is not Apaleo's; a 403 as a scope or permission the client lacks.
 *
 * Tokens. A token lives an hour (`expires_in`). Apaleo says to cache it and ask for a new one when it nears its end;
 * there is no refresh token. A token belongs to the client id and secret it was made for, not to a connection: it is
 * kept sealed in the store under a keyed name of the two, and every connection made with them uses it. A token
 * Apaleo refuses is replaced once, and a replacement is not asked for again within a minute.
 */
import { AdapterError, dayNumber, isoDay, type FetchLike } from "../../../kit/src/index.ts";

/**
 * BizPlug waits 8 seconds for a read call and the kit answers 503 at 7.5: a quote here makes up to three calls one
 * after the other (the token, what the property offers, the offers), so each gets a little less than its share.
 */
const READ_TIMEOUT_MS = 2_500;
const TOKEN_TIMEOUT_MS = 2_500;
/** A token is replaced this long before it ends. */
const REFRESH_EARLY_MS = 5 * 60_000;
/** A token refused although it is this new is not replaced again: the client id or the secret is wrong. */
const MIN_FORCED_REFRESH_MS = 60_000;
const MAX_CACHED = 5_000;
const RECONNECT = "Apaleo refused this client id and secret; connect the account again.";

/** The channel the offers and rate plans are read for: the one Apaleo's own booking engine sells through (apaleo.dev: IBE integration, Get offers). */
export const CHANNEL = "Ibe";

/** Apaleo answered and said no (a 4xx): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Apaleo refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** Apaleo's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Apaleo's rate limit was reached; try again shortly.", retryAfter);
  }
}

/** Apaleo does not take this client id and secret. */
export class CredentialsRefused extends AdapterError {
  constructor() {
    super("unauthorized", RECONNECT);
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Apaleo's ${what} was not in the documented form.`);

/** Seconds to wait after a 429: `Retry-After` is a number of seconds (the rate-limiting page). */
function retryAfterOf(res: Response): number {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 1;
}

/** The text of a name or description: Apaleo's examples show a plain string and a per-language object. */
export function text(v: unknown): string {
  if (typeof v === "string") return v;
  if (record(v)) {
    if (typeof v.en === "string") return v.en;
    for (const x of Object.values(v)) if (typeof x === "string") return x;
  }
  return "";
}

/** The date part of an ISO date or date-time, as Apaleo gives it in the property's own time zone: "2027-04-12T17:00:00+02:00". */
export function dateOf(v: unknown): string | null {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(v) ? v.slice(0, 10) : null;
}

export type ApaleoProperty = { id: string; name: string; currency: string; timeZone?: string };
export type ApaleoUnitGroup = { id: string; name: string; description: string; maxPersons: number };
/** A rate plan as Apaleo lists it: `checkIn` and `checkOut` are its time slice definition's times ("17:00:00"). */
export type ApaleoRatePlan = { id: string; code: string; unitGroupId: string; checkIn?: string; checkOut?: string };
/** One night of a rate plan: the price at the first occupancy and its restrictions. */
export type ApaleoRate = { date: string; price: unknown; closed: boolean; closedOnArrival: boolean; closedOnDeparture: boolean; minLengthOfStay?: number; maxLengthOfStay?: number };
/** One offer for one stay: a unit group sold at a rate plan, the total and what is on top of it. */
export type ApaleoOffer = {
  unitGroupId: string;
  ratePlanId: string;
  /** totalGrossAmount: the stay with VAT, without city tax and fees (apaleo.dev: IBE integration, Get offers). */
  total: unknown;
  currency: string;
  /** The nights of the offer's time slices, each with its own gross amount. */
  nights: { date: string; amount: unknown }[];
  /** How many fees, city taxes and mandatory services come with this offer on top of the total. */
  extras: { fees: number; cityTaxes: number; services: number };
  /** Why the offer cannot be booked (`validationMessages[].code`); empty when it can. */
  problems: string[];
};

/** An access token as it is kept: the token, when it ends and when Apaleo made it (ms). */
export type Access = { token: string; expiresAt: number; at: number };

/** Where tokens are kept for every instance: app.ts seals them in the store under the credentials' name. */
export type TokenShelf = {
  read(name: string): Promise<Access | null>;
  write(name: string, access: Access, ttlMs: number): Promise<void>;
};

/** Whose token: `name` stands for the client id and the secret (kit.secrets.name). */
export type Credentials = { name: string; clientId: string; clientSecret: string };

export type ApaleoDeps = { api: string; identity: string; fetch: FetchLike; now: () => number; shelf: TokenShelf; log: string };

/** Asks Apaleo's identity server for a token: one form POST with HTTP Basic authentication. */
async function requestToken(deps: ApaleoDeps, c: Credentials): Promise<Access> {
  let res: Response;
  try {
    res = await deps.fetch(`${deps.identity}/connect/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Apaleo did not answer in time.");
  }
  if (res.status === 429) throw new RateLimited(retryAfterOf(res));
  // A client the identity server does not know is answered 400 invalid_client or 401 [?]: both are "not these credentials".
  if (res.status >= 400 && res.status < 500) throw new CredentialsRefused();
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Apaleo answered ${res.status}.`);
  const r = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!record(r) || typeof r.access_token !== "string" || !r.access_token) throw broken("access token");
  const ttl = Number.isSafeInteger(r.expires_in) && (r.expires_in as number) > 0 ? (r.expires_in as number) * 1000 : 3600_000;
  const at = deps.now();
  return { token: r.access_token, expiresAt: at + ttl, at };
}

/** The access tokens of every Apaleo client this process serves. */
export class ApaleoTokens {
  private readonly deps: ApaleoDeps;
  private readonly cache = new Map<string, Access>();
  private readonly renewing = new Map<string, Promise<Access>>();
  constructor(deps: ApaleoDeps) {
    this.deps = deps;
  }

  private usable(a: Access, refused?: string) {
    return a.token !== refused && a.expiresAt - REFRESH_EARLY_MS > this.deps.now();
  }

  private hold(name: string, a: Access) {
    this.cache.delete(name);
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(name, a);
    return a;
  }

  /** A token to call with: the one kept for these credentials, else a new one. `refused`: Apaleo just refused it. */
  async token(c: Credentials, refused?: string): Promise<string> {
    const held = this.cache.get(c.name);
    if (held && this.usable(held, refused)) return held.token;
    // One renewal per client in this process, however many calls wait for it.
    const key = `${c.name}|${refused ?? ""}`;
    let running = this.renewing.get(key);
    if (!running) {
      running = this.renew(c, refused).finally(() => this.renewing.delete(key));
      this.renewing.set(key, running);
    }
    return (await running).token;
  }

  private async renew(c: Credentials, refused: string | undefined): Promise<Access> {
    const found = await this.deps.shelf.read(c.name).catch(() => null);
    if (found && this.usable(found, refused)) return this.hold(c.name, found);
    if (refused !== undefined) {
      const last = Math.max(found?.at ?? 0, this.cache.get(c.name)?.at ?? 0);
      if (last && this.deps.now() - last < MIN_FORCED_REFRESH_MS) throw new CredentialsRefused();
    }
    const access = await requestToken(this.deps, c);
    this.hold(c.name, access);
    try {
      await this.deps.shelf.write(c.name, access, Math.max(1_000, access.expiresAt - this.deps.now()));
    } catch {
      // Never the token itself. This process holds it; another instance asks Apaleo for one of its own.
      console.error(`${this.deps.log}: Apaleo's access token could not be written to the store`);
    }
    return access;
  }
}

function propertyOf(p: unknown): ApaleoProperty | null {
  if (!record(p) || typeof p.id !== "string" || !p.id) return null;
  const name = text(p.name).trim() || (typeof p.code === "string" ? p.code : "");
  const currency = typeof p.currencyCode === "string" ? p.currencyCode.trim().toUpperCase() : "";
  if (!name || !/^[A-Z]{3}$/.test(currency)) return null;
  return { id: p.id, name, currency, ...(typeof p.timeZone === "string" ? { timeZone: p.timeZone } : {}) };
}

/** One connection's calls. `access` gives the token to call with; given a refused one, another. */
export class ApaleoClient {
  private readonly deps: ApaleoDeps;
  private readonly access: (refused?: string) => Promise<string>;
  constructor(deps: ApaleoDeps, access: (refused?: string) => Promise<string>) {
    this.deps = deps;
    this.access = access;
  }

  /**
   * One GET, answering the parsed body, or null for a 204. It ends in one of three ways, kept apart:
   *   - the answer;
   *   - Apaleo said no and did nothing: `unauthorized`, RateLimited (429), Refused (other 4xx);
   *   - it is not known what Apaleo did: no answer in time, a 5xx, an answer that is not JSON.
   * A 401 is first read as a token that ended: a new one is made once and the call made again.
   */
  private async get(path: string, query: Record<string, string | undefined>): Promise<unknown> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, v);
    const qs = q.toString();
    let refused: string | undefined;
    for (;;) {
      const token = await this.access(refused);
      let res: Response;
      try {
        res = await this.deps.fetch(`${this.deps.api}${path}${qs ? `?${qs}` : ""}`, {
          method: "GET",
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          // Never followed: the token must not travel to another address.
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Apaleo did not answer in time.");
      }
      if (res.status === 401 && refused === undefined) {
        refused = token;
        continue;
      }
      // Refused again with a new token: the client no longer lets this key in.
      if (res.status === 401) throw new CredentialsRefused();
      if (res.status === 429) throw new RateLimited(retryAfterOf(res));
      if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
      if (res.status === 204) return null;
      if (!res.ok) throw new AdapterError("upstream_unavailable", `Apaleo answered ${res.status}.`);
      try {
        return await res.json();
      } catch {
        throw new AdapterError("upstream_unavailable", "Apaleo's answer was not JSON.");
      }
    }
  }

  /** The account's properties that are not archived, at most 500 (one page). */
  async properties(): Promise<ApaleoProperty[]> {
    const r = await this.get("/inventory/v1/properties", { pageSize: "500" });
    if (r === null) return [];
    if (!record(r) || !Array.isArray(r.properties)) throw broken("list of properties");
    const out: ApaleoProperty[] = [];
    for (const p of r.properties) {
      const one = propertyOf(p);
      if (one && !(record(p) && p.isArchived === true)) out.push(one);
    }
    return out;
  }

  /** One property. */
  async property(id: string): Promise<ApaleoProperty> {
    const r = await this.get(`/inventory/v1/properties/${encodeURIComponent(id)}`, {});
    const one = propertyOf(r);
    if (!one) throw broken("property");
    return one;
  }

  /** The bedroom unit groups of a property: what a guest can book. One without an id, a name or a capacity is left out. */
  async unitGroups(propertyId: string): Promise<ApaleoUnitGroup[]> {
    const r = await this.get("/inventory/v1/unit-groups", { propertyId, unitGroupTypes: "BedRoom", pageSize: "500" });
    if (r === null) return [];
    if (!record(r) || !Array.isArray(r.unitGroups)) throw broken("list of unit groups");
    const out: ApaleoUnitGroup[] = [];
    for (const g of r.unitGroups) {
      if (!record(g) || typeof g.id !== "string" || !g.id) continue;
      if (typeof g.type === "string" && g.type !== "BedRoom") continue;
      const name = text(g.name).trim() || (typeof g.code === "string" ? g.code : "");
      if (!name || !Number.isInteger(g.maxPersons) || (g.maxPersons as number) < 1) continue;
      out.push({ id: g.id, name, description: text(g.description), maxPersons: g.maxPersons as number });
    }
    return out;
  }

  /**
   * The rate plans of one code that a guest can book through the booking engine: bookable, not archived, over night,
   * sold on the Ibe channel, with no promo code and no company behind them. One per unit group: Apaleo's own example
   * has the id "BER-FLEX-SGL" for the code FLEX of the unit group BER-SGL (apaleo.dev: Get rates).
   */
  async ratePlans(propertyId: string, code: string): Promise<ApaleoRatePlan[]> {
    const r = await this.get("/rateplan/v1/rate-plans", { propertyId, ratePlanCodes: code, channelCodes: CHANNEL, pageSize: "500" });
    if (r === null) return [];
    if (!record(r) || !Array.isArray(r.ratePlans)) throw broken("list of rate plans");
    const out: ApaleoRatePlan[] = [];
    for (const p of r.ratePlans) {
      if (!record(p) || typeof p.id !== "string" || typeof p.code !== "string" || p.code !== code) continue;
      const unit = record(p.unitGroup) && typeof p.unitGroup.id === "string" ? p.unitGroup.id : "";
      if (!unit || p.isBookable !== true || p.isArchived === true) continue;
      if (Array.isArray(p.promoCodes) && p.promoCodes.length) continue;
      if (Array.isArray(p.companies) && p.companies.length) continue;
      if (Array.isArray(p.channelCodes) && !p.channelCodes.includes(CHANNEL)) continue;
      const slice = record(p.timeSliceDefinition) ? p.timeSliceDefinition : {};
      if (slice.template !== undefined && slice.template !== "OverNight") continue;
      out.push({
        id: p.id,
        code: p.code,
        unitGroupId: unit,
        ...(typeof slice.checkInTime === "string" ? { checkIn: slice.checkInTime } : {}),
        ...(typeof slice.checkOutTime === "string" ? { checkOut: slice.checkOutTime } : {}),
      });
    }
    return out;
  }

  /**
   * The rates of a rate plan for the nights from `from` to `lastNight` (both included). Apaleo's `to` is an end:
   * the rates that begin before it, so it is asked for the day after the last night. A night is the date its rate
   * begins on, in the property's own time zone ("2025-01-27T17:00:00+01:00", apaleo.dev: Get rates).
   */
  async rates(ratePlanId: string, from: string, lastNight: string): Promise<ApaleoRate[]> {
    const r = await this.get(`/rateplan/v1/rate-plans/${encodeURIComponent(ratePlanId)}/rates`, { from, to: isoDay(dayNumber(lastNight) + 1), pageSize: "500" });
    if (r === null) return [];
    if (!record(r) || !Array.isArray(r.rates)) throw broken("list of rates");
    const out: ApaleoRate[] = [];
    for (const x of r.rates) {
      const date = record(x) ? dateOf(x.from) : null;
      if (!record(x) || !date || date < from || date > lastNight) continue;
      const price = record(x.price) ? x.price.amount : undefined;
      const rest = record(x.restrictions) ? x.restrictions : {};
      const int = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : undefined);
      out.push({
        date,
        price,
        closed: rest.closed === true,
        closedOnArrival: rest.closedOnArrival === true,
        closedOnDeparture: rest.closedOnDeparture === true,
        ...(int(rest.minLengthOfStay) ? { minLengthOfStay: int(rest.minLengthOfStay) } : {}),
        ...(int(rest.maxLengthOfStay) ? { maxLengthOfStay: int(rest.maxLengthOfStay) } : {}),
      });
    }
    return out;
  }

  /** How many units of a unit group Apaleo can still sell each night from `from` to `to` (both included). */
  async sellable(propertyId: string, unitGroupId: string, from: string, to: string): Promise<Map<string, number>> {
    const r = await this.get("/availability/v1/unit-groups", { propertyId, from, to, unitGroupIds: unitGroupId, pageSize: "500" });
    const out = new Map<string, number>();
    if (r === null) return out;
    if (!record(r) || !Array.isArray(r.timeSlices)) throw broken("availability");
    for (const s of r.timeSlices) {
      const date = record(s) ? dateOf(s.from) : null;
      if (!record(s) || !date || !Array.isArray(s.unitGroups)) continue;
      for (const g of s.unitGroups) {
        if (record(g) && record(g.unitGroup) && g.unitGroup.id === unitGroupId && Number.isInteger(g.sellableCount)) out.set(date, g.sellableCount as number);
      }
    }
    return out;
  }

  /**
   * Apaleo's own offers for one stay of one unit group, with the ones that cannot be booked as well, and why
   * (`includeUnavailable`). `adults` is the number of adults in the room; children are not asked about: Apaleo prices
   * them by age, which stay/1 does not carry.
   */
  async offers(propertyId: string, unitGroupId: string, arrival: string, departure: string, adults: number): Promise<ApaleoOffer[]> {
    const r = await this.get("/booking/v1/offers", {
      propertyId,
      arrival,
      departure,
      adults: String(adults),
      unitGroupIds: unitGroupId,
      channelCode: CHANNEL,
      includeUnavailable: "true",
    });
    if (r === null) return [];
    if (!record(r) || !Array.isArray(r.offers)) throw broken("list of offers");
    const out: ApaleoOffer[] = [];
    for (const o of r.offers) {
      if (!record(o) || !record(o.unitGroup) || typeof o.unitGroup.id !== "string" || !record(o.ratePlan) || typeof o.ratePlan.id !== "string") continue;
      const total = record(o.totalGrossAmount) ? o.totalGrossAmount : null;
      const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);
      out.push({
        unitGroupId: o.unitGroup.id,
        ratePlanId: o.ratePlan.id,
        total: total?.amount,
        currency: typeof total?.currency === "string" ? total.currency : "",
        nights: (Array.isArray(o.timeSlices) ? o.timeSlices : []).flatMap((s) => {
          const date = record(s) ? dateOf(s.from) : null;
          return record(s) && date ? [{ date, amount: record(s.totalGrossAmount) ? s.totalGrossAmount.amount : undefined }] : [];
        }),
        extras: { fees: count(o.fees), cityTaxes: count(o.cityTaxes), services: count(o.services) },
        problems: (Array.isArray(o.validationMessages) ? o.validationMessages : []).flatMap((m) => (record(m) && typeof m.code === "string" ? [m.code] : [])),
      });
    }
    return out;
  }
}
