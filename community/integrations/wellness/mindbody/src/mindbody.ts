/**
 * Mindbody Public API v6 client (https://developers.mindbodyonline.com/PublicDocumentation/V6), one per connection.
 *
 * Every call sends three headers: `Api-Key` (the developer account's key: the deployment's, MINDBODY_API_KEY), `SiteId`
 * (the business's site) and, for the calls that need a staff member, `Authorization` with a staff user token issued by
 * POST /usertoken/issue from the staff member's username and password. Paths, query keys (`request.sessionTypeIds`)
 * and the PascalCase field names are the ones in Mindbody's official SDKs (github.com/mindbody/Mindbody-API-SDKs,
 * generated from the same definition as the documentation pages). Date-times Mindbody reads and writes have no offset:
 * they are the site's local time (Availability.StartDateTime: "in the site local time zone").
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** A refusal (4xx other than 401, 403 and 429) the caller judges: Mindbody's own error code, never its message. */
export class MindbodyError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`Mindbody answered ${status}`);
    this.status = status;
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read: two of these fit. A write is given longer. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Mindbody refused the saved staff login or this site's access; connect again (and check the site has activated this integration).";
/** A token is issued again this long before Mindbody says it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** Without an `Expires`, a token is used this long. */
const TOKEN_DEFAULT_MS = 60 * 60_000;

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export type Login = { username: string; password: string };
type Token = { header: string; until: number };

/** Staff user tokens, shared by the clients of one adapter: one per site and username, reissued before they expire. */
export class TokenCache {
  private readonly tokens = new Map<string, Token>();
  get(key: string, now: number): string | null {
    const t = this.tokens.get(key);
    return t && now < t.until ? t.header : null;
  }
  set(key: string, header: string, until: number) {
    if (this.tokens.size >= 2_000) this.tokens.delete(this.tokens.keys().next().value!);
    this.tokens.set(key, { header, until });
  }
  drop(key: string) {
    this.tokens.delete(key);
  }
}

export class MindbodyClient {
  private readonly api: string;
  private readonly apiKey: string;
  private readonly siteId: string;
  private readonly login: Login;
  private readonly fetchImpl: FetchLike;
  private readonly tokens: TokenCache;
  private readonly now: () => number;

  constructor(o: { api: string; apiKey: string; siteId: string; login: Login; fetch: FetchLike; tokens: TokenCache; now: () => number }) {
    this.api = o.api;
    this.apiKey = o.apiKey;
    this.siteId = o.siteId;
    this.login = o.login;
    this.fetchImpl = o.fetch;
    this.tokens = o.tokens;
    this.now = o.now;
  }

  private get tokenKey() {
    return `${this.siteId} ${this.login.username}`;
  }

  private async send(method: "GET" | "POST", path: string, auth: string | null, body?: unknown): Promise<{ res: Response; answer: unknown }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          "Api-Key": this.apiKey,
          SiteId: this.siteId,
          accept: "application/json",
          ...(auth ? { Authorization: auth } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Mindbody did not answer in time.");
    }
    return { res, answer: await bodyOf(res) };
  }

  /** POST /usertoken/issue: a staff user token for the connection's login, as `<TokenType> <AccessToken>`. */
  async issueToken(): Promise<string> {
    const { res, answer } = await this.send("POST", "/usertoken/issue", null, { Username: this.login.username, Password: this.login.password });
    if (res.ok) {
      const a = answer as { TokenType?: unknown; AccessToken?: unknown; Expires?: unknown } | null;
      if (!a || typeof a.AccessToken !== "string" || !a.AccessToken) throw new AdapterError("upstream_unavailable", "Mindbody's user token was not in the documented form.");
      const header = `${typeof a.TokenType === "string" && a.TokenType ? a.TokenType : "Bearer"} ${a.AccessToken}`;
      const expires = typeof a.Expires === "string" ? Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(a.Expires) ? a.Expires : `${a.Expires}Z`) : NaN;
      const until = Number.isNaN(expires) ? this.now() + TOKEN_DEFAULT_MS : expires - TOKEN_MARGIN_MS;
      this.tokens.set(this.tokenKey, header, until);
      return header;
    }
    this.fail(res, answer, true);
  }

  private fail(res: Response, answer: unknown, issuing = false): never {
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Mindbody's rate limit was reached; try again shortly.", 30);
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Mindbody answered ${res.status}.`);
    // Mindbody's error body: { "Error": { "Message", "Code" } } (the SDK's ApiError has Message and Code).
    const a = answer as { Error?: { Code?: unknown }; Code?: unknown } | null;
    const code = a?.Error?.Code ?? a?.Code;
    // A wrong staff login answers 400 or 401 at /usertoken/issue: the business must connect again.
    if (res.status === 401 || res.status === 403 || issuing) throw new AdapterError("unauthorized", RECONNECT);
    throw new MindbodyError(res.status, typeof code === "string" ? code.slice(0, 60) : "unknown");
  }

  /** One API call with a staff user token; a token Mindbody no longer accepts is issued again once. */
  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let auth = this.tokens.get(this.tokenKey, this.now()) ?? (await this.issueToken());
    let { res, answer } = await this.send(method, path, auth, body);
    if (res.status === 401) {
      this.tokens.drop(this.tokenKey);
      auth = await this.issueToken();
      ({ res, answer } = await this.send(method, path, auth, body));
    }
    if (res.ok) {
      if (!answer || typeof answer !== "object") throw new AdapterError("upstream_unavailable", "Mindbody's answer was not in the documented form.");
      return answer as T;
    }
    this.fail(res, answer);
  }

  /** GET /site/sites?request.siteIds=<site>: the site, with its time zone and country. */
  async site(): Promise<MbSite | null> {
    const r = await this.call<{ Sites?: MbSite[] }>("GET", `/site/sites?${q({ "request.siteIds": this.siteId })}`);
    return (r.Sites ?? []).find((s) => String(s?.Id) === this.siteId) ?? r.Sites?.[0] ?? null;
  }

  /** GET /site/locations. */
  async locations(): Promise<MbLocation[]> {
    const r = await this.call<{ Locations?: MbLocation[] }>("GET", `/site/locations?${q({ "request.limit": "200" })}`);
    return Array.isArray(r.Locations) ? r.Locations.filter((l) => l && typeof l.Id === "number") : [];
  }

  /** GET /site/sessiontypes?request.onlineOnly=true: the session types clients may book online. */
  async sessionTypes(): Promise<MbSessionType[]> {
    const r = await this.call<{ SessionTypes?: MbSessionType[] }>("GET", `/site/sessiontypes?${q({ "request.onlineOnly": "true", "request.limit": "200" })}`);
    if (!Array.isArray(r.SessionTypes)) throw new AdapterError("upstream_unavailable", "Mindbody's session types were not in the documented form.");
    return r.SessionTypes.filter((s) => s && typeof s.Id === "number");
  }

  /** GET /staff/staff?request.filters=AppointmentInstructor (&request.locationId). */
  async staff(locationId: number): Promise<MbStaff[]> {
    const r = await this.call<{ StaffMembers?: MbStaff[] }>("GET", `/staff/staff?${q({ "request.filters": "AppointmentInstructor", "request.locationId": String(locationId), "request.limit": "200" })}`);
    return Array.isArray(r.StaffMembers) ? r.StaffMembers.filter((s) => s && typeof s.Id === "number") : [];
  }

  /** GET /appointment/activesessiontimes?request.sessionTypeIds=<id>: the start times the business allows (dates ignored). */
  async activeSessionTimes(sessionTypeId: number): Promise<string[]> {
    const r = await this.call<{ ActiveSessionTimes?: unknown[] }>("GET", `/appointment/activesessiontimes?${q({ "request.sessionTypeIds": String(sessionTypeId), "request.limit": "200" })}`);
    return Array.isArray(r.ActiveSessionTimes) ? r.ActiveSessionTimes.filter((t): t is string => typeof t === "string") : [];
  }

  /**
   * GET /appointment/bookableitems: the staff availabilities of one session type at one location between two local
   * date-times, every page up to `pages` pages of 200.
   */
  async bookableItems(o: { sessionTypeId: number; locationId: number; start: string; end: string; staffId?: string; appointmentId?: number }, pages = 3): Promise<MbAvailability[]> {
    const out: MbAvailability[] = [];
    for (let page = 0; page < pages; page++) {
      const r = await this.call<{ Availabilities?: MbAvailability[]; PaginationResponse?: { TotalResults?: number } }>(
        "GET",
        `/appointment/bookableitems?${q({ "request.sessionTypeIds": String(o.sessionTypeId), "request.locationIds": String(o.locationId), "request.startDate": o.start, "request.endDate": o.end, ...(o.staffId ? { "request.staffIds": o.staffId } : {}), ...(o.appointmentId ? { "request.appointmentId": String(o.appointmentId) } : {}), "request.limit": "200", "request.offset": String(page * 200) })}`,
      );
      if (!Array.isArray(r.Availabilities)) throw new AdapterError("upstream_unavailable", "Mindbody's bookable items were not in the documented form.");
      out.push(...r.Availabilities);
      const total = r.PaginationResponse?.TotalResults;
      if (typeof total !== "number" || out.length >= total || r.Availabilities.length === 0) break;
    }
    return out;
  }

  /** GET /appointment/staffappointments with filters (`request.appointmentIds`, `request.clientId`, `request.staffIds`, dates). */
  async staffAppointments(filters: Record<string, string>): Promise<MbAppointment[]> {
    const r = await this.call<{ Appointments?: MbAppointment[] }>("GET", `/appointment/staffappointments?${q({ ...filters, "request.limit": "200" })}`);
    return Array.isArray(r.Appointments) ? r.Appointments.filter((a) => a && typeof a.Id === "number") : [];
  }

  /** GET /client/clients?request.searchText=<text>. */
  async clients(searchText: string): Promise<MbClient[]> {
    const r = await this.call<{ Clients?: MbClient[] }>("GET", `/client/clients?${q({ "request.searchText": searchText, "request.limit": "50" })}`);
    return Array.isArray(r.Clients) ? r.Clients : [];
  }

  /** POST /client/addclient. */
  addClient = async (c: Record<string, unknown>) => (await this.call<{ Client?: MbClient }>("POST", "/client/addclient", c)).Client ?? null;
  /** POST /appointment/addappointment. */
  addAppointment = async (a: Record<string, unknown>) => (await this.call<{ Appointment?: MbAppointment }>("POST", "/appointment/addappointment", a)).Appointment ?? null;
  /** POST /appointment/updateappointment (a new time, or `Execute: "cancel"`). */
  updateAppointment = async (a: Record<string, unknown>) => (await this.call<{ Appointment?: MbAppointment }>("POST", "/appointment/updateappointment", a)).Appointment ?? null;
}

const q = (o: Record<string, string>) => new URLSearchParams(o).toString();

// The fields this adapter reads, as the SDK models name them.
export type MbSite = { Id: number; Name?: string; TimeZone?: string; CountryCode?: string; CurrencyIsoCode?: string; ContactEmail?: string };
export type MbLocation = { Id: number; Name?: string; Address?: string; Address2?: string; City?: string; StateProvCode?: string; PostalCode?: string; Phone?: string; SiteID?: number };
export type MbSessionType = { Id: number; Name?: string; Type?: string; DefaultTimeLength?: number; StaffTimeLength?: number; OnlineDescription?: string; ProgramId?: number; Category?: string };
export type MbStaff = { Id: number; Name?: string; DisplayName?: string; FirstName?: string; LastName?: string; AppointmentInstructor?: boolean };
export type MbAvailability = {
  Id?: number;
  Staff?: MbStaff;
  SessionType?: MbSessionType;
  StartDateTime?: string;
  EndDateTime?: string;
  BookableEndDateTime?: string;
  Location?: MbLocation;
  IsMasked?: boolean;
};
export type MbAppointment = {
  Id: number;
  Status?: string;
  StartDateTime?: string;
  EndDateTime?: string;
  Duration?: number;
  SessionTypeId?: number;
  LocationId?: number;
  StaffId?: number;
  ClientId?: string;
  PartnerExternalId?: string;
  Notes?: string;
};
export type MbClient = { Id?: string; UniqueId?: number; FirstName?: string; LastName?: string; Email?: string; MobilePhone?: string };
