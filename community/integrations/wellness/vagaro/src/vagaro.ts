/**
 * Vagaro's public API ("Enterprise Business API", v2: https://docs.vagaro.com/public/reference/api-introduction), one
 * client per connection. Every call this adapter makes, with the page that documents it:
 *
 *   POST {api}/{region}/api/v2/merchants/generate-access-token     https://docs.vagaro.com/public/reference/generate-access-token
 *        { clientId, clientSecretKey, scope } -> data { access_token, expires_in }
 *   POST {api}/{region}/api/v2/locations?pageNumber=&pageSize=     https://docs.vagaro.com/public/reference/retrieve-locations
 *        { businessId? } -> data { locations: [...], nextPage }
 *   POST {api}/{region}/api/v2/services?pageNumber=&pageSize=      https://docs.vagaro.com/public/reference/retrieve-services
 *        { businessId } -> data { services: [...], nextPage }
 *   POST {api}/{region}/api/v2/employees                           https://docs.vagaro.com/public/reference/retrieve-employee
 *        { businessId, serviceProviderId } -> data { employeeFirstName, employeeLastName, isActive, isOnlineBookingActive, ... }
 *   POST {api}/{region}/api/v2/appointments/availability           https://docs.vagaro.com/public/reference/search-availability
 *        { businessId, appointmentDate, bookingItems: [{ serviceId, serviceProviderIds? }] }
 *        -> data [ { items: [{ serviceProviderId, serviceProvider, serviceId, duration }], appointmentDate, timeSlot: ["09:00"] } ]
 *
 * `region` is the business's Vagaro region, the subdomain of its Vagaro login (us04): https://docs.vagaro.com/public/reference/basics.
 * Every call but the token's sends the token in an `accessToken` header; the scope is "read access", which every call
 * here asks for. Answers are wrapped as `{ status, responseCode, message, data }`; 401 is an expired or refused token,
 * 429 a rate limit (responseCode 1038). Vagaro's API has no call that makes, changes or cancels an appointment, and
 * none that answers a location's time zone or opening hours (README: what Vagaro's API offers).
 */
import { createHash } from "node:crypto";
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read: one Vagaro call gets this long, the kit answers 503 a little before 8. */
const TIMEOUT_MS = 3_500;
/** A token is minted again this long before Vagaro says it runs out (expires_in: 3600 seconds in its example). */
const EARLY_MS = 5 * 60_000;
const MAX_TOKENS = 5_000;
/** Vagaro's largest page (pageSize max=100), and how many pages are read at most. */
const PAGE = 100;
const MAX_PAGES = 5;
/** The scope every call here needs ("Required scope is \"read access\"" on each page above). */
export const SCOPE = "read access";

export type Credentials = { region: string; clientId: string; clientSecret: string };
type Token = { value: string; until: number };
/** Access tokens per region and client id: one map per adapter, shared by its clients. */
export type Tokens = Map<string, Token>;

export type VagaroLocation = {
  businessId: string;
  businessName?: string;
  businessPhone?: string;
  businessEmail?: string;
  streetAddress?: string;
  businessWebsite?: string;
  vagaroListingUrl?: string;
  city?: string;
  regionCode?: string;
  countryCode?: string;
  postalCode?: string;
  listedOnVagaro?: boolean;
};
export type VagaroPerformer = { serviceProviderId: string; price?: number; priceWithTax?: number; currency?: string; durationMinutes?: number };
export type VagaroService = {
  serviceId: string;
  serviceTitle: string;
  parentServiceTitle?: string;
  currency?: string;
  showOnlineStatus?: string;
  showPriceAsStartingPoint?: boolean;
  type?: string;
  servicePerformedBy: VagaroPerformer[];
};
export type VagaroEmployee = { serviceProviderId: string; firstName: string; lastName: string; active: boolean; bookable: boolean };
export type VagaroOpenDay = { appointmentDate: string; timeSlot: string[]; items: { serviceProviderId: string; serviceProvider?: string; serviceId?: string; duration?: number }[] };

/** Vagaro answered and said no (a 4xx other than 401 and 429), and did nothing. */
export class VagaroRefused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Vagaro refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Vagaro's ${what} was not in the documented form.`);
const RECONNECT = "Vagaro refused the client ID and secret; connect again with the ones in Vagaro's Developer Settings.";

export class VagaroClient {
  private readonly api: string;
  private readonly creds: Credentials;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly tokens: Tokens;

  constructor(api: string, creds: Credentials, fetchImpl: FetchLike, now: () => number = Date.now, tokens: Tokens = new Map()) {
    this.api = api;
    this.creds = creds;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.tokens = tokens;
  }

  private url(path: string) {
    return `${this.api}/${encodeURIComponent(this.creds.region)}/api/v2${path}`;
  }
  private get tokenKey() {
    // The secret is part of the key, hashed: credentials changed at a reconnect never reuse the old token.
    return createHash("sha256").update(`${this.creds.region}\n${this.creds.clientId}\n${this.creds.clientSecret}`).digest("base64url");
  }

  /** One POST. The body is parsed; a status that is not 200 is thrown as what it means. */
  private async post(path: string, body: unknown, token?: string): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", ...(token ? { accessToken: token } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // Never followed: the business's credentials and token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Vagaro did not answer in time.");
    }
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Vagaro's rate limit was reached; try again shortly.", 60);
    if (res.status >= 500) throw new AdapterError("upstream_unavailable", `Vagaro answered ${res.status}.`);
    let json: unknown = null;
    try {
      const text = await res.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      if (res.ok) throw new AdapterError("upstream_unavailable", "Vagaro's answer was not JSON.");
    }
    return { status: res.status, json };
  }

  /** generate-access-token: the business's client ID and secret for a token, kept in memory until shortly before it runs out. */
  async token(fresh = false): Promise<string> {
    const hit = this.tokens.get(this.tokenKey);
    if (!fresh && hit && hit.until > this.now()) return hit.value;
    const r = await this.post("/merchants/generate-access-token", { clientId: this.creds.clientId, clientSecretKey: this.creds.clientSecret, scope: SCOPE });
    if (r.status === 400 || r.status === 401 || r.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (r.status !== 200) throw new VagaroRefused(r.status);
    const data = record(r.json) ? r.json.data : undefined;
    const value = record(data) ? str(data.access_token) : undefined;
    if (!value || value.length > 4096 || /[^\x21-\x7e]/.test(value)) throw broken("access token");
    const seconds = record(data) && typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
    this.tokens.delete(this.tokenKey);
    if (this.tokens.size >= MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!);
    this.tokens.set(this.tokenKey, { value, until: this.now() + Math.max(60_000, seconds * 1000 - EARLY_MS) });
    return value;
  }

  /** A call with the token; a token Vagaro refused (expired early) is minted once more before giving up. */
  private async call(path: string, body: unknown): Promise<unknown> {
    let r = await this.post(path, body, await this.token());
    if (r.status === 401) r = await this.post(path, body, await this.token(true));
    if (r.status === 401 || r.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (r.status !== 200) throw new VagaroRefused(r.status);
    if (!record(r.json) || !("data" in r.json)) throw broken(`answer to ${path}`);
    return r.json.data;
  }

  /** Every page of a paged list (`pageNumber`, `pageSize`, `data.<key>`, `data.nextPage`), at most MAX_PAGES. */
  private async pages(path: string, key: string, body: unknown): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await this.call(`${path}?pageNumber=${page}&pageSize=${PAGE}`, body);
      const list = record(data) ? data[key] : undefined;
      if (!Array.isArray(list)) throw broken(key);
      out.push(...list.filter(record));
      if (!record(data) || !data.nextPage || list.length < PAGE) break;
    }
    return out;
  }

  /** retrieve-locations: the one location `businessId` names, or every location the credentials open. */
  async locations(businessId?: string): Promise<VagaroLocation[]> {
    const list = await this.pages("/locations", "locations", businessId ? { businessId } : {});
    return list
      .filter((l) => typeof l.businessId === "string" && l.businessId)
      .map((l) => ({
        businessId: l.businessId as string,
        ...Object.fromEntries(
          ["businessName", "businessPhone", "businessEmail", "streetAddress", "businessWebsite", "vagaroListingUrl", "city", "regionCode", "countryCode", "postalCode"]
            .filter((k) => typeof l[k] === "string" && l[k])
            .map((k) => [k, l[k]]),
        ),
        ...(typeof l.listedOnVagaro === "boolean" ? { listedOnVagaro: l.listedOnVagaro } : {}),
      }));
  }

  /** retrieve-services: the location's services and add-ons, each with who performs it, at what price and length. */
  async services(businessId: string): Promise<VagaroService[]> {
    const list = await this.pages("/services", "services", { businessId });
    return list
      .filter((s) => typeof s.serviceId === "string" && s.serviceId && typeof s.serviceTitle === "string" && s.serviceTitle)
      .map((s) => ({
        serviceId: s.serviceId as string,
        serviceTitle: s.serviceTitle as string,
        ...(typeof s.parentServiceTitle === "string" ? { parentServiceTitle: s.parentServiceTitle } : {}),
        ...(typeof s.currency === "string" ? { currency: s.currency } : {}),
        ...(typeof s.showOnlineStatus === "string" ? { showOnlineStatus: s.showOnlineStatus } : {}),
        ...(typeof s.showPriceAsStartingPoint === "boolean" ? { showPriceAsStartingPoint: s.showPriceAsStartingPoint } : {}),
        ...(typeof s.type === "string" ? { type: s.type } : {}),
        servicePerformedBy: (Array.isArray(s.servicePerformedBy) ? s.servicePerformedBy : [])
          .filter((p): p is Record<string, unknown> => record(p) && typeof p.serviceProviderId === "string" && Boolean(p.serviceProviderId))
          .map((p) => ({
            serviceProviderId: p.serviceProviderId as string,
            ...(typeof p.price === "number" ? { price: p.price } : {}),
            ...(typeof p.priceWithTax === "number" ? { priceWithTax: p.priceWithTax } : {}),
            ...(typeof p.currency === "string" ? { currency: p.currency } : {}),
            ...(Number.isInteger(p.durationMinutes) ? { durationMinutes: p.durationMinutes as number } : {}),
          })),
      }));
  }

  /**
   * retrieve-employee: one service provider. Only the name and whether they are active and booked online are kept;
   * the rest of what Vagaro answers about a person (email, phone, address, birthday) is never read further.
   */
  async employee(businessId: string, serviceProviderId: string): Promise<VagaroEmployee | null> {
    let data: unknown;
    try {
      data = await this.call("/employees", { businessId, serviceProviderId });
    } catch (e) {
      if (e instanceof VagaroRefused && (e.answered === 400 || e.answered === 404)) return null;
      throw e;
    }
    if (!record(data)) return null;
    const firstName = str(data.employeeFirstName) ?? "";
    const lastName = str(data.employeeLastName) ?? "";
    if (!firstName && !lastName) return null;
    return { serviceProviderId, firstName, lastName, active: data.isActive !== false, bookable: data.isOnlineBookingActive !== false };
  }

  /** search-availability: the open start times (local "HH:MM") of one service on one day, per provider. */
  async availability(businessId: string, serviceId: string, date: string, providerIds: string[] = []): Promise<VagaroOpenDay[]> {
    const data = await this.call("/appointments/availability", {
      businessId,
      appointmentDate: date,
      bookingItems: [{ serviceId, ...(providerIds.length ? { serviceProviderIds: providerIds } : {}) }],
    });
    if (data === null) return [];
    if (!Array.isArray(data)) throw broken("availability");
    return data.filter(record).map((d) => ({
      appointmentDate: typeof d.appointmentDate === "string" ? d.appointmentDate.slice(0, 10) : "",
      timeSlot: Array.isArray(d.timeSlot) ? d.timeSlot.filter((t): t is string => typeof t === "string") : [],
      items: (Array.isArray(d.items) ? d.items : [])
        .filter((i): i is Record<string, unknown> => record(i) && typeof i.serviceProviderId === "string")
        .map((i) => ({
          serviceProviderId: i.serviceProviderId as string,
          ...(typeof i.serviceProvider === "string" ? { serviceProvider: i.serviceProvider } : {}),
          ...(typeof i.serviceId === "string" ? { serviceId: i.serviceId } : {}),
          ...(Number.isInteger(i.duration) ? { duration: i.duration as number } : {}),
        })),
    }));
  }
}
