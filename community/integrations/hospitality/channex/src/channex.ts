/**
 * The client for Channex's API v1 (https://docs.channex.io, "FOR PMS"; each reference page carries its OpenAPI
 * definition): the one file that is all about Channex. The calls it makes, each from the page named; a [?] is not
 * confirmed by the documentation (README: Not verified against a live Channex account):
 *
 *   user-api-key: <the key>                                           every call (API Reference: API Key Access)
 *   GET /properties?pagination[page]=1&pagination[limit]=100          { data: [ { id, attributes: { title, currency, is_active } } ], meta: { total } }
 *   GET /properties/{id}                                              { data: { id, attributes: { title, currency, is_active } } }
 *   GET /room_types?filter[property_id]=&pagination[page]=&pagination[limit]=100
 *                                                                     { data: [ { id, attributes: { title, occ_adults, occ_children, room_kind, content: { description, photos: [ { url } ] } } } ], meta: { total } }
 *   GET /rate_plans?filter[property_id]=&pagination[page]=&pagination[limit]=100
 *                                                                     { data: [ { id, attributes: { title, sell_mode, currency, tax_set_id, children_fee },
 *                                                                       relationships: { room_type: { data: { id } }, parent_rate_plan?, channel? } } ], meta: { total } }
 *   GET /restrictions?filter[property_id]=&filter[date][gte]=&filter[date][lte]=&filter[restrictions]=rate,availability,...
 *                                                                     { data: { "<rate plan id>": { "<date>": { rate, availability, stop_sell, closed_to_arrival,
 *                                                                       closed_to_departure, min_stay_arrival, min_stay_through, max_stay } } } }
 *   GET /tax_sets/{id}                                                { data: { attributes: { taxes: [ { is_inclusive, taxes: [ ... ] } ] } } }   (Taxes and Tax Sets)
 *
 * A list answers 10 entries unless asked for more, 100 at most (API Reference: Pagination). `filter[date][lte]` is
 * included (Read Restrictions API). Every amount is a decimal written as text ("100.00"). A key Channex does not take
 * is 401, a limit 429 with Retry-After in seconds (API Rate Limits), anything else it refuses a 4xx with
 * { errors: { code, title } }. A property the key cannot reach answers /restrictions with an empty `data`, not an
 * error. Every call here is a read: this adapter makes no booking in Channex (README: Not built, and why).
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read; a quote makes up to three rounds of calls one after the other. */
const READ_TIMEOUT_MS = 2_400;
const RECONNECT = "Channex refused the saved API key; connect the property again with a new key.";
const PAGE = 100;
/** A property's room types and rate plans are read this far: 300 of each. */
const MAX_PAGES = 3;
/** What is read for every night, by the names of Channex's Read Restrictions API. */
const VALUES = ["rate", "availability", "stop_sell", "closed_to_arrival", "closed_to_departure", "min_stay_arrival", "min_stay_through", "max_stay"];

export type Property = { id: string; title: string; currency: string };
export type RoomType = { id: string; title: string; adults: number; children: number; kind: string; description?: string; photos: string[] };
export type RatePlan = {
  id: string;
  title: string;
  roomTypeId: string;
  /** `per_room`: one price whatever the number of guests; `per_person`: a price for each number of guests. */
  sellMode: string;
  currency: string;
  taxSetId: string | null;
  childrenFee: unknown;
  /** Its rate follows a parent rate plan. */
  derived: boolean;
  /** Made by a channel for its own mapping, not by the property. */
  byChannel: boolean;
};
/** One night of a rate plan, as /restrictions gives it. `complete` is false when a value asked for did not come. */
export type Night = { complete: boolean; rate: unknown; availability: unknown; stopSell: boolean; closedToArrival: boolean; closedToDeparture: boolean; minStayArrival: unknown; minStayThrough: unknown; maxStay: unknown };
/** The nights of every rate plan of a property: rate plan id, then date. */
export type Nights = Map<string, Map<string, Night>>;

/** Channex answered and said no (a 4xx): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Channex refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** Channex's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Channex's rate limit was reached; try again shortly.", retryAfter);
  }
}

const retryAfterOf = (res: Response) => {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 60;
};
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const broken = (what: string) => new AdapterError("upstream_unavailable", `Channex's ${what} was not in the documented form.`);
/** The id of a related resource: relationships.<name>.data.id, or "". */
const related = (rel: unknown, name: string) => {
  const r = record(rel) ? rel[name] : undefined;
  const d = record(r) ? r.data : undefined;
  return record(d) ? text(d.id) : "";
};

export type ChannexDeps = { api: string; fetch: FetchLike };

export class ChannexClient {
  private readonly deps: ChannexDeps;
  private readonly apiKey: string;
  constructor(deps: ChannexDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One GET. It ends in one of three ways: the answer (an object with `data`); Channex said no and did nothing
   * (`unauthorized` for 401, RateLimited for 429, Refused for another 4xx); or nobody knows (no answer in time, a
   * 5xx, an answer that is not JSON).
   */
  private async get(path: string, query: [string, string][] = []): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}${query.length ? `?${new URLSearchParams(query)}` : ""}`, {
        method: "GET",
        headers: { "user-api-key": this.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Channex did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Channex answered ${res.status}.`);
    let r: unknown;
    try {
      r = await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Channex's answer was not JSON.");
    }
    if (!record(r) || !("data" in r)) throw broken(`answer to ${path}`);
    return r;
  }

  /** Every entry of a list, at most MAX_PAGES pages of 100, read one after the other. */
  private async list(path: string, query: [string, string][], what: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.get(path, [...query, ["pagination[page]", String(page)], ["pagination[limit]", String(PAGE)]]);
      if (!Array.isArray(r.data)) throw broken(what);
      out.push(...r.data.filter(record));
      const total = record(r.meta) ? Number(r.meta.total) : NaN;
      if (r.data.length < PAGE || !Number.isFinite(total) || out.length >= total) break;
    }
    return out;
  }

  private propertyOf(d: unknown): Property | null {
    const a = record(d) ? d.attributes : undefined;
    if (!record(d) || !record(a) || !text(d.id) || typeof a.title !== "string" || typeof a.currency !== "string") return null;
    return { id: text(d.id), title: a.title, currency: a.currency.trim().toUpperCase() };
  }

  /** The properties the key opens (the first 100, by title). */
  async properties(): Promise<Property[]> {
    const r = await this.get("/properties", [["pagination[page]", "1"], ["pagination[limit]", String(PAGE)]]);
    if (!Array.isArray(r.data)) throw broken("list of properties");
    return r.data.map((d) => this.propertyOf(d)).filter((p): p is Property => p !== null);
  }

  /** One property: its title and its default currency. A property the key does not open is Refused (404 or 403). */
  async property(id: string): Promise<Property> {
    const p = this.propertyOf((await this.get(`/properties/${encodeURIComponent(id)}`)).data);
    if (!p) throw broken("property");
    return p;
  }

  /** The property's room types. One without a title or a number of adult bed spaces is left out. */
  async roomTypes(propertyId: string): Promise<RoomType[]> {
    const out: RoomType[] = [];
    for (const d of await this.list("/room_types", [["filter[property_id]", propertyId]], "list of room types")) {
      const a = d.attributes;
      if (!record(a) || !text(d.id) || typeof a.title !== "string" || !Number.isInteger(a.occ_adults)) continue;
      const content = record(a.content) ? a.content : {};
      out.push({
        id: text(d.id),
        title: a.title,
        adults: a.occ_adults as number,
        children: Number.isInteger(a.occ_children) && (a.occ_children as number) > 0 ? (a.occ_children as number) : 0,
        kind: text(a.room_kind) || "room",
        ...(typeof content.description === "string" ? { description: content.description } : {}),
        // Photo objects with a `url` (Photos resource): only https addresses are kept.
        photos: (Array.isArray(content.photos) ? content.photos : []).map((p) => (record(p) ? text(p.url) : "")).filter((u) => /^https:\/\/[^\s]+$/.test(u)),
      });
    }
    return out;
  }

  /** The property's rate plans, with the room type each one sells. */
  async ratePlans(propertyId: string): Promise<RatePlan[]> {
    const out: RatePlan[] = [];
    for (const d of await this.list("/rate_plans", [["filter[property_id]", propertyId]], "list of rate plans")) {
      const a = d.attributes;
      const roomTypeId = related(d.relationships, "room_type");
      if (!record(a) || !text(d.id) || !roomTypeId || typeof a.sell_mode !== "string" || typeof a.currency !== "string") continue;
      out.push({
        id: text(d.id),
        title: text(a.title),
        roomTypeId,
        sellMode: a.sell_mode,
        currency: a.currency.trim().toUpperCase(),
        taxSetId: text(a.tax_set_id) || null,
        childrenFee: a.children_fee,
        derived: Boolean(related(d.relationships, "parent_rate_plan")),
        byChannel: Boolean(related(d.relationships, "channel")),
      });
    }
    return out;
  }

  /**
   * Rates, rooms left and restrictions for every rate plan of the property, night by night, from `from` to `to`
   * (both included). One call answers for the whole property. Empty when the key cannot reach the property.
   */
  async restrictions(propertyId: string, from: string, to: string): Promise<Nights> {
    const r = await this.get("/restrictions", [["filter[property_id]", propertyId], ["filter[date][gte]", from], ["filter[date][lte]", to], ["filter[restrictions]", VALUES.join(",")]]);
    if (!record(r.data)) throw broken("rates and restrictions");
    const out: Nights = new Map();
    for (const [plan, dates] of Object.entries(r.data)) {
      if (!record(dates)) throw broken("rates and restrictions");
      const nights = new Map<string, Night>();
      for (const [date, n] of Object.entries(dates)) {
        if (!record(n)) continue;
        nights.set(date, {
          complete: typeof n.stop_sell === "boolean" && typeof n.closed_to_arrival === "boolean" && typeof n.closed_to_departure === "boolean" && "rate" in n && "availability" in n,
          rate: n.rate,
          availability: n.availability,
          stopSell: n.stop_sell === true,
          closedToArrival: n.closed_to_arrival === true,
          closedToDeparture: n.closed_to_departure === true,
          minStayArrival: n.min_stay_arrival,
          minStayThrough: n.min_stay_through,
          maxStay: n.max_stay,
        });
      }
      out.set(plan, nights);
    }
    return out;
  }

  /** Whether every tax and fee of a tax set is included in the rate (`is_inclusive`), those inside another too. */
  async taxesIncluded(taxSetId: string): Promise<boolean> {
    const d = (await this.get(`/tax_sets/${encodeURIComponent(taxSetId)}`)).data;
    const a = record(d) ? d.attributes : undefined;
    if (!record(a) || !Array.isArray(a.taxes)) throw broken("tax set");
    const included = (taxes: unknown[], depth: number): boolean =>
      depth < 6 && taxes.every((t) => record(t) && t.is_inclusive === true && (t.taxes === undefined || t.taxes === null || (Array.isArray(t.taxes) && included(t.taxes, depth + 1))));
    return included(a.taxes, 0);
  }
}
