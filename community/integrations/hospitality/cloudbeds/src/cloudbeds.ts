/**
 * The client for Cloudbeds' PMS API v1.3 (https://developers.cloudbeds.com, OpenAPI files in
 * https://github.com/cloudbeds/openapi-specs): the one file that is all about Cloudbeds. The calls it makes, from the
 * reference pages (developers.cloudbeds.com/reference/<method>); a [?] is not confirmed by the documentation (README:
 * Not verified against a live Cloudbeds account):
 *
 *   x-api-key: cbat_...                                              every call
 *   GET /getHotels                                                   { success, data: [ { propertyID, propertyName, propertyCurrency: [ { currencyCode } ] } ], total }
 *   GET /getHotelDetails?propertyID=                                 { success, data: { propertyName, propertyCurrency: { currencyCode }, propertyPolicy, propertyBookingUrl } }
 *   GET /getRoomTypes?propertyIDs=&pageNumber=&pageSize=             { success, data: [ { roomTypeID, roomTypeName, roomTypeDescription, maxGuests, roomTypePhotos } ], total }
 *   GET /getRatePlans?propertyIDs=&roomTypeID=&startDate=&endDate=&adults=&children=&detailedRates=true
 *                                                                    { success, data: [ { roomTypeID, ratePlanID?, roomRateDetailed: [ { date, totalRate, roomsAvailable, closedToArrival, closedToDeparture, blocked, minLos, maxLos } ] } ] }
 *   GET /getRoomsFeesAndTaxes?propertyID=&startDate=&endDate=&roomsTotal=&roomsCount=&adultsPerRoom=&childrenPerRoom=
 *                                                                    { success, data: { fees: [ { feeName, totalFees } ], taxes: [ { feeName, totalTaxes } ], grandTotal } }
 *
 * A refusal Cloudbeds explains comes as HTTP 200 with { success: false, message } (docs: Common API errors); a key it
 * does not take as 401 access_denied; its limit (10 requests a second) as 429 with Retry-After. Amounts are JSON
 * numbers in the property's currency, a few of them strings. Every call here is a read: this adapter makes no
 * reservation in Cloudbeds (README: Not built, and why).
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read; a quote makes up to three calls one after the other. */
const READ_TIMEOUT_MS = 2_500;
const RECONNECT = "Cloudbeds refused the saved API key; connect the property again with a new key.";

export type Hotel = { propertyID: string; propertyName: string };
export type HotelDetails = { propertyID: string; name: string; currency: string; checkIn?: string; checkOut?: string; bookingUrl?: string };
export type RoomType = { id: string; name: string; maxGuests: number; description?: string; photos: string[] };
/** One night of a room type's base rate, as getRatePlans gives it with detailedRates=true. */
export type RateNight = { date: string; totalRate: unknown; roomsAvailable: unknown; closedToArrival: boolean; closedToDeparture: boolean; blocked: boolean; minLos: unknown; maxLos: unknown };
export type FeesAndTaxes = { grandTotal: unknown; lines: { label: string; amount: unknown }[] };

/** Cloudbeds answered and said no (a 4xx, or success:false): it did nothing. `message` stays here, never in an answer. */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly said: string;
  constructor(answered: number, said = "") {
    super("upstream_unavailable", `Cloudbeds refused the request (${answered}).`);
    this.answered = answered;
    this.said = said;
  }
}

/** Cloudbeds' rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Cloudbeds' rate limit was reached; try again shortly.", retryAfter);
  }
}

const retryAfterOf = (res: Response) => {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 60;
};
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** An id as Cloudbeds writes it since v1.2: a string (an old integer is read as one too). */
const idOf = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : Number.isSafeInteger(v) ? String(v) : "");
const broken = (what: string) => new AdapterError("upstream_unavailable", `Cloudbeds' ${what} was not in the documented form.`);
/** "14:00", "14:00:00" or "2:00 PM" as HH:MM, or undefined. [?] the documentation types it only as "time". */
export function hhmm(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/.exec(v.trim());
  if (!m) return undefined;
  let h = Number(m[1]);
  if (m[3]) {
    if (h < 1 || h > 12) return undefined;
    h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
  }
  return h <= 23 && Number(m[2]) <= 59 ? `${String(h).padStart(2, "0")}:${m[2]}` : undefined;
}

export type CloudbedsDeps = { api: string; fetch: FetchLike };

export class CloudbedsClient {
  private readonly deps: CloudbedsDeps;
  private readonly apiKey: string;
  constructor(deps: CloudbedsDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One GET. It ends in one of three ways: the answer (success: true); Cloudbeds said no and did nothing
   * (`unauthorized` for 401, RateLimited for 429, Refused for another 4xx or success: false); or nobody knows (no
   * answer in time, a 5xx, an answer that is not JSON).
   */
  private async get(method: string, query: Record<string, string>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}/${method}?${new URLSearchParams(query)}`, {
        method: "GET",
        headers: { "x-api-key": this.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Cloudbeds did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Cloudbeds answered ${res.status}.`);
    let r: unknown;
    try {
      r = await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Cloudbeds' answer was not JSON.");
    }
    if (!record(r) || typeof r.success !== "boolean") throw broken(`answer to ${method}`);
    if (!r.success) {
      const said = typeof r.message === "string" ? r.message : "";
      // "User who approved this connection is not active anymore": the key will not work again.
      if (/not active anymore/i.test(said)) throw new AdapterError("unauthorized", RECONNECT);
      throw new Refused(200, said);
    }
    return r;
  }

  /** The properties the key opens (getHotels, the first 100). */
  async hotels(): Promise<Hotel[]> {
    const r = await this.get("getHotels", { pageNumber: "1", pageSize: "100" });
    if (!Array.isArray(r.data)) throw broken("list of properties");
    return r.data.filter(record).map((h) => ({ propertyID: idOf(h.propertyID), propertyName: typeof h.propertyName === "string" ? h.propertyName : "" })).filter((h) => h.propertyID);
  }

  /** One property: its name, its currency, its check-in and check-out times and its booking-engine page. */
  async details(propertyID: string): Promise<HotelDetails> {
    const r = await this.get("getHotelDetails", { propertyID });
    const d = r.data;
    if (!record(d) || !record(d.propertyCurrency) || typeof d.propertyCurrency.currencyCode !== "string") throw broken("property details");
    const policy = record(d.propertyPolicy) ? d.propertyPolicy : {};
    const checkIn = hhmm(policy.propertyCheckInTime);
    const checkOut = hhmm(policy.propertyCheckOutTime);
    return {
      propertyID: idOf(d.propertyID) || propertyID,
      name: typeof d.propertyName === "string" ? d.propertyName : "",
      currency: d.propertyCurrency.currencyCode.trim().toUpperCase(),
      ...(checkIn ? { checkIn } : {}),
      ...(checkOut ? { checkOut } : {}),
      ...(typeof d.propertyBookingUrl === "string" && d.propertyBookingUrl ? { bookingUrl: d.propertyBookingUrl } : {}),
    };
  }

  /** The property's room types, archived ones left out, at most 5 pages of 100. */
  async roomTypes(propertyID: string): Promise<RoomType[]> {
    const out: RoomType[] = [];
    for (let page = 1; page <= 5; page++) {
      const r = await this.get("getRoomTypes", { propertyIDs: propertyID, pageNumber: String(page), pageSize: "100" });
      if (!Array.isArray(r.data)) throw broken("list of room types");
      for (const t of r.data) {
        if (!record(t) || t.archivedAt) continue;
        const id = idOf(t.roomTypeID);
        if (!id || typeof t.roomTypeName !== "string" || !Number.isInteger(t.maxGuests)) continue;
        out.push({
          id,
          name: t.roomTypeName,
          maxGuests: t.maxGuests as number,
          ...(typeof t.roomTypeDescription === "string" ? { description: t.roomTypeDescription } : {}),
          // An array of strings here ([?] what they hold is not stated): only https addresses are kept.
          photos: Array.isArray(t.roomTypePhotos) ? t.roomTypePhotos.filter((p): p is string => typeof p === "string" && /^https:\/\/[^\s]+$/.test(p)) : [],
        });
      }
      const total = Number(r.total);
      if (r.data.length < 100 || !Number.isFinite(total) || out.length >= total) break;
    }
    return out;
  }

  /**
   * The base rate of one room type, night by night, from `from` to `to`. The base rate (BAR) is the plan without a
   * ratePlanID (docs: Booking engine blueprint). An empty list when Cloudbeds has no rate in the window (it answers
   * success:false "No rate found" for that).
   */
  async baseRate(propertyID: string, roomTypeID: string, from: string, to: string, guests?: { adults: number; children: number }): Promise<RateNight[]> {
    let r: Record<string, unknown>;
    try {
      r = await this.get("getRatePlans", {
        propertyIDs: propertyID,
        roomTypeID,
        startDate: from,
        endDate: to,
        detailedRates: "true",
        ...(guests ? { adults: String(guests.adults), children: String(guests.children) } : {}),
      });
    } catch (e) {
      if (e instanceof Refused && e.answered === 200 && /no rate found/i.test(e.said)) return [];
      throw e;
    }
    if (!Array.isArray(r.data)) throw broken("rate plans");
    const base = r.data.find((p) => record(p) && idOf(p.roomTypeID) === roomTypeID && !p.ratePlanID);
    if (!base) return [];
    if (!record(base) || !Array.isArray(base.roomRateDetailed)) throw broken("rate plans");
    return base.roomRateDetailed
      .filter((n): n is Record<string, unknown> => record(n) && typeof n.date === "string")
      .map((n) => ({
        date: n.date as string,
        totalRate: n.totalRate,
        roomsAvailable: n.roomsAvailable,
        closedToArrival: n.closedToArrival === true,
        closedToDeparture: n.closedToDeparture === true,
        blocked: n.blocked === true,
        minLos: n.minLos,
        maxLos: n.maxLos,
      }));
  }

  /** Cloudbeds' own fees, taxes and grand total for one room at `roomsTotal` (a decimal, as text). */
  async feesAndTaxes(propertyID: string, stay: { check_in: string; check_out: string; adults: number; children: number }, roomsTotal: string): Promise<FeesAndTaxes> {
    const r = await this.get("getRoomsFeesAndTaxes", {
      propertyID,
      startDate: stay.check_in,
      endDate: stay.check_out,
      roomsTotal,
      roomsCount: "1",
      adultsPerRoom: String(stay.adults),
      childrenPerRoom: String(stay.children),
    });
    const d = r.data;
    if (!record(d) || !("grandTotal" in d)) throw broken("fees and taxes");
    const lines = [
      ...(Array.isArray(d.fees) ? d.fees : []).filter(record).map((f) => ({ label: typeof f.feeName === "string" ? f.feeName : "", amount: f.totalFees })),
      ...(Array.isArray(d.taxes) ? d.taxes : []).filter(record).map((t) => ({ label: typeof t.feeName === "string" ? t.feeName : "", amount: t.totalTaxes })),
    ];
    return { grandTotal: d.grandTotal, lines };
  }
}
