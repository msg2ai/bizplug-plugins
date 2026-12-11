/**
 * The client for Mews's Connector API (https://docs.mews.com/connector-api): the one file that is all about Mews.
 * Every call is an HTTP POST with a JSON body to `<PlatformAddress>/api/connector/v1/<Resource>/<Action>`, case
 * sensitive (docs: Usage guidelines > Requests); `ClientToken`, `AccessToken` and `Client` travel in that body, not in a
 * header (docs: Usage guidelines > Authentication). The calls this adapter makes, with the page each comes from
 * (https://docs.mews.com/connector-api/operations/<page>.md), all of them reads:
 *
 *   configuration/get                     (configuration)       { Enterprise: { Id, Name, TimeZoneIdentifier, Pricing, IsPortfolio, Currencies: [ { Currency, IsDefault, IsEnabled } ] }, Service }
 *   services/getAll                       (services)            { Services: [ { Id, IsActive, Names, Data: { Discriminator, Value: { StartOffset, EndOffset, TimeUnitPeriod } } } ], Cursor }
 *   resourceCategories/getAll             (resourcecategories)  { ResourceCategories: [ { Id, ServiceId, IsActive, Type, Names, Descriptions, Capacity, ExtraCapacity } ], Cursor }
 *   ageCategories/getAll                  (agecategories)       { AgeCategories: [ { Id, Classification, MinimalAge, MaximalAge, IsActive } ], Cursor }
 *   rates/getAll                          (rates)               { Rates: [ { Id, Type, IsActive, IsEnabled, IsPublic, IsDefault, Names } ], Cursor }
 *   services/getAvailability              (services)            { TimeUnitStartsUtc: [], CategoryAvailabilities: [ { CategoryId, Availabilities: [] } ] }
 *   rates/getPricing                      (rates)               { Currency, TimeUnitStartsUtc: [], CategoryPrices: [ { CategoryId, AmountPrices: [ Amount ] } ] }
 *   reservations/price                    (reservations)        { ReservationPrices: [ { Identifier, TotalAmount: Amount, AdditionalExpenses: [ { Type, Amount } ] } ] }
 *
 * An Amount is { Currency, NetValue, GrossValue, TaxValues, Breakdown } with decimals as JSON numbers
 * (docs: _objects#amount). The paged calls take `Limitation: { Count, Cursor }` and answer the `Cursor` of the last item
 * (docs: Usage guidelines > Pagination). A refusal is an HTTP status with { Message, RequestId, Details }: 400 invalid
 * request, 401 invalid or expired credentials, 403 a rule of the business, 408 too heavy a request, 429 the request limit
 * (200 per AccessToken in 30 seconds) with a Retry-After header, 5xx Mews's own fault (docs: Usage guidelines > Responses).
 * This adapter makes no reservation in Mews and creates no customer (README: Not built, and why).
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read; the calls of one quote run partly in parallel, and a calendar makes two. */
const READ_TIMEOUT_MS = 3_500;
/** Connecting reads more of the property, and BizPlug waits 20 seconds for it. */
const CONNECT_TIMEOUT_MS = 6_000;
const PAGE = 100;
const RECONNECT = "Mews refused the saved access token; connect the property again with a new access token.";

/** One call's time limit. */
export type Pace = { timeoutMs?: number };
export const CONNECT_PACE: Pace = { timeoutMs: CONNECT_TIMEOUT_MS };

export type Enterprise = { id: string; name: string; currency: string; pricing: "Gross" | "Net"; timeZone: string; isPortfolio: boolean; defaultServiceId?: string };
/** A bookable service counted in days, with its default check-in and check-out as minutes since local midnight. */
export type Service = { id: string; name: string; startMinutes?: number; endMinutes?: number };
export type Category = { id: string; type: string; name: string; description?: string; capacity: number; extraCapacity: number };
export type AgeCategory = { id: string; classification: string; maxAge: number | null };
export type Rate = { id: string; name: string; isDefault: boolean };
/** An Amount as Mews writes it; the value stays `unknown` until `toMinor` has read it. */
export type Amount = { currency: string; gross: unknown };
export type Pricing = { currency: string; starts: string[]; byCategory: Map<string, (Amount | null)[]> };
export type Availability = { starts: string[]; byCategory: Map<string, number[]> };
export type StayPrice = { total: Amount; expenses: { type: string; amount: Amount }[] };

/** Mews answered and said no (a 4xx): it did nothing. Its `Message` stays here, never in an answer. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Mews refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** Mews's request limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Mews's request limit was reached; try again shortly.", retryAfter);
  }
}

const retryAfterOf = (res: Response) => {
  const n = Number(res.headers.get("retry-after"));
  // Mews says Retry-After is the primary signal but may leave it out (docs: Requests > Request limits).
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 30;
};
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Mews's ${what} was not in the documented form.`);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : "");

/** Localized text is an object of language code to text (docs: _objects#localized-text): US English first, then any English, then the first. */
export function localized(v: unknown, language = "en-US"): string {
  if (!record(v)) return "";
  const texts = Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string" && Boolean(e[1].trim()));
  const pick = texts.find(([k]) => k === language) ?? texts.find(([k]) => k.toLowerCase().startsWith("en")) ?? texts[0];
  return pick ? pick[1].trim() : "";
}

/** "P0M0DT15H0M0S" as 900 minutes, or undefined when it has months or days in it (docs: services > Bookable service data). */
export function offsetMinutes(v: unknown): number | undefined {
  const m = typeof v === "string" ? /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v) : null;
  if (!m || Number(m[1] ?? 0) || Number(m[2] ?? 0) || Number(m[3] ?? 0) || Number(m[6] ?? 0)) return undefined;
  const minutes = Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0);
  return minutes < 24 * 60 ? minutes : undefined;
}

function amountOf(v: unknown, what: string): Amount {
  if (!record(v) || typeof v.Currency !== "string" || !("GrossValue" in v)) throw broken(what);
  return { currency: v.Currency.trim().toUpperCase(), gross: v.GrossValue };
}

export type MewsDeps = {
  /** The platform address: https://api.mews.com, or https://api.mews-demo.com. */
  api: string;
  fetch: FetchLike;
  /** The integration's own ClientToken (an operator's setting, not a business's). */
  clientToken: string;
  /** `Client`: the name and version of this application. */
  client: string;
};

export class MewsClient {
  private readonly deps: MewsDeps;
  private readonly accessToken: string;
  constructor(deps: MewsDeps, accessToken: string) {
    this.deps = deps;
    this.accessToken = accessToken;
  }

  /**
   * One call. It ends in one of three ways: the answer; Mews said no and did nothing (`unauthorized` for 401,
   * RateLimited for 429, Refused for another 4xx); or nobody knows (no answer in time, a 408 or 5xx, not JSON).
   */
  private async post(path: string, body: Record<string, unknown>, pace: Pace = {}): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}/api/connector/v1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ClientToken: this.deps.clientToken, AccessToken: this.accessToken, Client: this.deps.client, ...body }),
        signal: AbortSignal.timeout(pace.timeoutMs ?? READ_TIMEOUT_MS),
        // Never followed: the business's access token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Mews did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status === 408) throw new AdapterError("upstream_unavailable", "Mews took too long to answer.");
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Mews answered ${res.status}.`);
    let r: unknown;
    try {
      r = await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Mews's answer was not JSON.");
    }
    if (!record(r)) throw broken(`answer to ${path}`);
    return r;
  }

  /** A paged call: pages of 100 until one is short, at most `maxPages` (docs: Pagination). */
  private async all(path: string, body: Record<string, unknown>, key: string, maxPages: number, pace?: Pace): Promise<unknown[]> {
    const out: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const r = await this.post(path, { ...body, Limitation: { Count: PAGE, ...(cursor ? { Cursor: cursor } : {}) } }, pace);
      const items = r[key];
      if (!Array.isArray(items)) throw broken(`list from ${path}`);
      out.push(...items);
      cursor = str(r.Cursor) || undefined;
      if (items.length < PAGE || !cursor) break;
    }
    return out;
  }

  /** The property the AccessToken opens: its name, time zone, pricing and its default currency. */
  async enterprise(pace?: Pace): Promise<Enterprise> {
    const r = await this.post("configuration/get", {}, pace);
    const e = r.Enterprise;
    if (!record(e) || !str(e.Id) || !str(e.TimeZoneIdentifier) || !Array.isArray(e.Currencies) || (e.Pricing !== "Gross" && e.Pricing !== "Net")) throw broken("configuration");
    const currencies = e.Currencies.filter(record);
    const chosen = currencies.find((c) => c.IsDefault === true) ?? currencies.find((c) => c.IsEnabled === true);
    if (!chosen || typeof chosen.Currency !== "string") throw broken("list of currencies");
    return {
      id: str(e.Id),
      name: str(e.Name),
      currency: chosen.Currency.trim().toUpperCase(),
      pricing: e.Pricing,
      timeZone: str(e.TimeZoneIdentifier),
      isPortfolio: e.IsPortfolio === true,
      ...(record(r.Service) && str(r.Service.Id) ? { defaultServiceId: str(r.Service.Id) } : {}),
    };
  }

  /** The active services that sell nights: bookable, counted in days (hours and months are not stays). */
  async services(pace?: Pace): Promise<Service[]> {
    const all = await this.all("services/getAll", { ServiceType: "Bookable" }, "Services", 3, pace);
    const out: Service[] = [];
    for (const s of all) {
      if (!record(s) || s.IsActive !== true || !str(s.Id) || !record(s.Data) || s.Data.Discriminator !== "Bookable" || !record(s.Data.Value)) continue;
      const v = s.Data.Value;
      if ((v.TimeUnitPeriod ?? v.TimeUnit) !== "Day") continue;
      const start = offsetMinutes(v.StartOffset);
      const end = offsetMinutes(v.EndOffset);
      out.push({ id: str(s.Id), name: localized(s.Names) || str(s.Name), ...(start !== undefined ? { startMinutes: start } : {}), ...(end !== undefined ? { endMinutes: end } : {}) });
    }
    return out;
  }

  /** The active resource categories of the service, at most 5 pages of 100. Mews calls a room type a resource category. */
  async categories(serviceId: string, pace?: Pace): Promise<Category[]> {
    const all = await this.all("resourceCategories/getAll", { ServiceIds: [serviceId], ActivityStates: ["Active"] }, "ResourceCategories", 5, pace);
    const out: Category[] = [];
    for (const c of all) {
      if (!record(c) || c.IsActive === false || !str(c.Id) || !str(c.Type) || !Number.isInteger(c.Capacity)) continue;
      const description = localized(c.Descriptions);
      out.push({
        id: str(c.Id),
        type: str(c.Type),
        name: localized(c.Names) || localized(c.ShortNames),
        ...(description ? { description } : {}),
        capacity: c.Capacity as number,
        extraCapacity: Number.isInteger(c.ExtraCapacity) && (c.ExtraCapacity as number) > 0 ? (c.ExtraCapacity as number) : 0,
      });
    }
    return out;
  }

  /** The service's active age categories: the guests of a stay are priced as Adult and Child. */
  async ageCategories(serviceId: string, pace?: Pace): Promise<AgeCategory[]> {
    const all = await this.all("ageCategories/getAll", { ServiceIds: [serviceId], ActivityStates: ["Active"] }, "AgeCategories", 1, pace);
    return all.filter(record).flatMap((a) =>
      str(a.Id) && str(a.Classification) && a.IsActive !== false ? [{ id: str(a.Id), classification: str(a.Classification), maxAge: Number.isInteger(a.MaximalAge) ? (a.MaximalAge as number) : null }] : [],
    );
  }

  /**
   * The public rates a guest can book, active and enabled. Mews answers the newest first and has no filter for the
   * default rate, so a property with hundreds of availability-block rates takes several pages: at most `maxPages`.
   */
  async publicRates(serviceId: string, maxPages: number, pace?: Pace): Promise<Rate[]> {
    const all = await this.all("rates/getAll", { ServiceIds: [serviceId], ActivityStates: ["Active"], Extent: { Rates: true, RateGroups: false, AvailabilityBlockAssignments: false } }, "Rates", maxPages, pace);
    return all.filter(record).flatMap((r) =>
      str(r.Id) && r.Type === "Public" && r.IsActive !== false && r.IsEnabled === true && r.IsPublic === true ? [{ id: str(r.Id), name: localized(r.Names) || str(r.Name), isDefault: r.IsDefault === true }] : [],
    );
  }

  /** One rate by its id, when it is one a guest can book. */
  async rate(serviceId: string, rateId: string, pace?: Pace): Promise<Rate | undefined> {
    const r = await this.post("rates/getAll", { ServiceIds: [serviceId], RateIds: [rateId], Extent: { Rates: true, RateGroups: false, AvailabilityBlockAssignments: false }, Limitation: { Count: 1 } }, pace);
    if (!Array.isArray(r.Rates)) throw broken("list of rates");
    const found = r.Rates.filter(record).find((x) => str(x.Id).toLowerCase() === rateId.toLowerCase());
    return found && found.Type === "Public" && found.IsActive !== false && found.IsEnabled === true && found.IsPublic === true ? { id: str(found.Id), name: localized(found.Names) || str(found.Name), isDefault: found.IsDefault === true } : undefined;
  }

  /** How many resources of each category are free, per night, from the first night's start to the last night's start (UTC instants). */
  async availability(serviceId: string, firstUtc: string, lastUtc: string): Promise<Availability> {
    const r = await this.post("services/getAvailability", { ServiceId: serviceId, FirstTimeUnitStartUtc: firstUtc, LastTimeUnitStartUtc: lastUtc });
    if (!Array.isArray(r.TimeUnitStartsUtc) || !Array.isArray(r.CategoryAvailabilities) || !r.TimeUnitStartsUtc.every((s) => typeof s === "string")) throw broken("availability");
    const byCategory = new Map<string, number[]>();
    for (const c of r.CategoryAvailabilities.filter(record)) {
      if (!str(c.CategoryId) || !Array.isArray(c.Availabilities) || c.Availabilities.length !== r.TimeUnitStartsUtc.length || !c.Availabilities.every((n) => Number.isInteger(n))) throw broken("availability of a category");
      byCategory.set(str(c.CategoryId), c.Availabilities as number[]);
    }
    return { starts: r.TimeUnitStartsUtc as string[], byCategory };
  }

  /** What a rate costs each category each night, as Mews prices it for its default occupancy. */
  async pricing(rateId: string, firstUtc: string, lastUtc: string): Promise<Pricing> {
    const r = await this.post("rates/getPricing", { RateId: rateId, FirstTimeUnitStartUtc: firstUtc, LastTimeUnitStartUtc: lastUtc });
    if (typeof r.Currency !== "string" || !Array.isArray(r.TimeUnitStartsUtc) || !Array.isArray(r.CategoryPrices) || !r.TimeUnitStartsUtc.every((s) => typeof s === "string")) throw broken("pricing");
    const byCategory = new Map<string, (Amount | null)[]>();
    for (const c of r.CategoryPrices.filter(record)) {
      if (!str(c.CategoryId) || !Array.isArray(c.AmountPrices) || c.AmountPrices.length !== r.TimeUnitStartsUtc.length) throw broken("pricing of a category");
      byCategory.set(str(c.CategoryId), c.AmountPrices.map((a) => (a === null ? null : amountOf(a, "price of a night"))));
    }
    return { currency: r.Currency.trim().toUpperCase(), starts: r.TimeUnitStartsUtc as string[], byCategory };
  }

  /**
   * Mews's own price of one stay (reservations/price): `TotalAmount` plus the `AdditionalExpenses` it lists, which
   * together are "the price the customer pays" (docs: reservations > Price reservations). No reservation is made and
   * no customer is needed. The call does not check the capacity of the category, so the caller does.
   */
  async price(q: { serviceId: string; rateId: string; categoryId: string; startUtc: string; endUtc: string; adultId: string; adults: number; childId?: string; children: number }): Promise<StayPrice> {
    const counts = [{ AgeCategoryId: q.adultId, Count: q.adults }, ...(q.children > 0 && q.childId ? [{ AgeCategoryId: q.childId, Count: q.children }] : [])].filter((c) => c.Count > 0);
    const r = await this.post("reservations/price", {
      ServiceId: q.serviceId,
      Reservations: [{ Identifier: "quote", StartUtc: q.startUtc, EndUtc: q.endUtc, RequestedCategoryId: q.categoryId, RateId: q.rateId, PersonCounts: counts }],
    });
    const prices = r.ReservationPrices;
    if (!Array.isArray(prices) || prices.length !== 1 || !record(prices[0])) throw broken("price");
    const p = prices[0];
    if (!Array.isArray(p.AdditionalExpenses)) throw broken("additional expenses");
    return {
      total: amountOf(p.TotalAmount, "total price"),
      expenses: p.AdditionalExpenses.map((e) => {
        if (!record(e) || !str(e.Type)) throw broken("additional expense");
        return { type: str(e.Type), amount: amountOf(e.Amount, "additional expense") };
      }),
    };
  }
}
