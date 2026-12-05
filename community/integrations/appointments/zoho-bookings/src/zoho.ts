/**
 * Zoho Bookings API v1 client (https://www.zoho.com/bookings/help/api/v1/), one per connection.
 *
 * Access is OAuth 2.0: a refresh token of the business's own Zoho client (a "Self Client" in the Zoho API console,
 * scope `zohobookings.data.CREATE`) is turned into an access token at the business's data centre's accounts server
 * (`POST <accounts>/oauth/v2/token`, `grant_type=refresh_token`), which lasts an hour and is sent as
 * `Authorization: Zoho-oauthtoken <token>`. Zoho lets one refresh token make at most 10 access tokens in 10 minutes,
 * so src/app.ts keeps the access token (sealed, in the kit's store) and asks again only when it ends or is refused.
 *
 * Every Bookings answer comes in `{ response: { status, returnvalue } }`. Reads send query parameters; writes send
 * multipart form-data, as each reference page says. Data centres are an allow-list (DATA_CENTRES): the business picks
 * one by its code, never by an address, so its credentials go only to Zoho.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/**
 * Zoho's data centres: the accounts server (Zoho OAuth "Multi DC" page) and the API domain. The API domains of US
 * (www.zohoapis.com), EU (www.zohoapis.eu), IN (www.zohoapis.in) and CN (www.zohoapis.com.cn) are named in Zoho's
 * docs; the others follow the same pattern and are to verify (README).
 */
export const DATA_CENTRES = {
  us: { accounts: "https://accounts.zoho.com", api: "https://www.zohoapis.com" },
  eu: { accounts: "https://accounts.zoho.eu", api: "https://www.zohoapis.eu" },
  in: { accounts: "https://accounts.zoho.in", api: "https://www.zohoapis.in" },
  au: { accounts: "https://accounts.zoho.com.au", api: "https://www.zohoapis.com.au" },
  jp: { accounts: "https://accounts.zoho.jp", api: "https://www.zohoapis.jp" },
  ca: { accounts: "https://accounts.zohocloud.ca", api: "https://www.zohoapis.ca" },
  sa: { accounts: "https://accounts.zoho.sa", api: "https://www.zohoapis.sa" },
  uk: { accounts: "https://accounts.zoho.uk", api: "https://www.zohoapis.uk" },
  cn: { accounts: "https://accounts.zoho.com.cn", api: "https://www.zohoapis.com.cn" },
} as const;
export type DataCentre = keyof typeof DATA_CENTRES;
export const isDataCentre = (v: unknown): v is DataCentre => typeof v === "string" && Object.hasOwn(DATA_CENTRES, v);

/** Zoho said no and did nothing (a 4xx other than 401 and 429, or a `failure` in its envelope). The caller decides what it means. */
export class ZohoError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Zoho Bookings refused the request (${status})`);
    this.status = status;
  }
}

/** BizPlug waits 8 seconds for a read: a day of open times is asked for several staff at once (src/app.ts). */
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 12_000;
const TOKEN_TIMEOUT_MS = 3_000;
export const RECONNECT = "Zoho refused the saved authorisation; create a new refresh token (Zoho API console, Self Client) and connect again.";

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Zoho Bookings' ${what} was not in the documented form.`);

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** POST <accounts>/oauth/v2/token. A refused credential answers 200 with `error` (invalid_code, invalid_client...). */
export async function token(fetchImpl: FetchLike, dc: DataCentre, form: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string }> {
  let res: Response;
  try {
    res = await fetchImpl(`${DATA_CENTRES[dc].accounts}/oauth/v2/token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Zoho's accounts server did not answer in time.");
  }
  const r = await bodyOf(res);
  if (res.status === 429) throw new AdapterError("upstream_unavailable", "Zoho's token limit was reached; try again in a few minutes.", 120);
  if (res.status >= 500) throw new AdapterError("upstream_unavailable", `Zoho's accounts server answered ${res.status}.`);
  if (record(r) && typeof r.error === "string") {
    // "Access Denied" / too many requests is Zoho's limit of 10 access tokens per refresh token in 10 minutes.
    if (/too many|access denied/i.test(String(r.error_description ?? r.error))) throw new AdapterError("upstream_unavailable", "Zoho's token limit was reached; try again in a few minutes.", 120);
    throw new AdapterError("unauthorized", RECONNECT);
  }
  if (!res.ok || !record(r) || typeof r.access_token !== "string" || !/^[\x21-\x7e]{10,500}$/.test(r.access_token)) throw new AdapterError("upstream_unavailable", "Zoho's token answer was not in the documented form.");
  const expires = Number(r.expires_in);
  return { access_token: r.access_token, expires_in: Number.isFinite(expires) && expires > 0 ? expires : 3600, ...(typeof r.refresh_token === "string" ? { refresh_token: r.refresh_token } : {}) };
}

/** An access token, and a way to say it was refused (src/app.ts renews it, once). */
export type TokenSource = { get(fresh?: boolean): Promise<string> };

export class ZohoClient {
  private readonly api: string;
  private readonly tokens: TokenSource;
  private readonly fetchImpl: FetchLike;

  constructor(dc: DataCentre, tokens: TokenSource, fetchImpl: FetchLike) {
    this.api = `${DATA_CENTRES[dc].api}/bookings/v1/json`;
    this.tokens = tokens;
    this.fetchImpl = fetchImpl;
  }

  /**
   * One call: the `returnvalue` of a successful answer. A 401 renews the access token once and tries again (an access
   * token can end before its hour). Throws ZohoError for a refusal, AdapterError for what the contract can say.
   */
  async call(method: "GET" | "POST", path: string, params: Record<string, string>, timeoutMs?: number): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const access = await this.tokens.get(attempt > 0);
      let res: Response;
      try {
        const form = new FormData();
        for (const [k, v] of Object.entries(params)) form.append(k, v);
        res = await this.fetchImpl(method === "GET" ? `${this.api}/${path}?${new URLSearchParams(params)}` : `${this.api}/${path}`, {
          method,
          headers: { authorization: `Zoho-oauthtoken ${access}`, accept: "application/json" },
          ...(method === "POST" ? { body: form } : {}),
          signal: AbortSignal.timeout(timeoutMs ?? (method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS)),
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Zoho Bookings did not answer in time.");
      }
      const answer = await bodyOf(res);
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
      if (res.status === 429) throw new AdapterError("upstream_unavailable", "Zoho Bookings' API limit was reached; try again later.", 60);
      if (res.status >= 500 || res.status < 200 || (res.status >= 300 && res.status < 400)) throw new AdapterError("upstream_unavailable", `Zoho Bookings answered ${res.status}.`);
      if (res.status >= 400) throw new ZohoError(res.status);
      const response = record(answer) && record(answer.response) ? answer.response : null;
      if (!response) throw broken("answer");
      const value = response.returnvalue;
      // A refusal comes in the envelope: `status: "failure"` (to verify: where Zoho puts it, README).
      if (response.status !== "success" || (record(value) && value.status === "failure")) throw new ZohoError(400);
      return value;
    }
  }

  /** GET workspaces: [{ id, name, embed_url }]. */
  async workspaces(): Promise<ZohoWorkspace[]> {
    const r = await this.call("GET", "workspaces", {});
    const data = record(r) ? r.data : null;
    if (!Array.isArray(data)) throw broken("workspaces");
    return data.filter((w): w is ZohoWorkspace => record(w) && typeof w.id === "string" && typeof w.name === "string");
  }

  /** GET services?workspace_id=: every service of one workspace. */
  async services(workspaceId: string): Promise<ZohoService[]> {
    const r = await this.call("GET", "services", { workspace_id: workspaceId });
    const data = record(r) ? r.data : null;
    if (!Array.isArray(data)) throw broken("services");
    return data.filter((s): s is ZohoService => record(s) && typeof s.id === "string" && typeof s.name === "string");
  }

  /** GET staffs?workspace_id=. */
  async staffs(workspaceId: string): Promise<ZohoStaff[]> {
    const r = await this.call("GET", "staffs", { workspace_id: workspaceId });
    const data = record(r) ? r.data : null;
    if (!Array.isArray(data)) throw broken("staff");
    return data.filter((s): s is ZohoStaff => record(s) && typeof s.id === "string" && typeof s.name === "string");
  }

  /**
   * GET availableslots?service_id=&staff_id=&selected_date=dd-MMM-yyyy: one date, one staff member. Answers the open
   * start times as Zoho writes them ("10:00", or "07:00 AM" by the account's time format) and the time zone they are in.
   */
  async slots(serviceId: string, staffId: string, date: string, timeoutMs?: number): Promise<{ times: string[]; timeZone: string | null }> {
    const r = await this.call("GET", "availableslots", { service_id: serviceId, staff_id: staffId, selected_date: date }, timeoutMs);
    if (!record(r)) throw broken("open times");
    const zone = typeof r.time_zone === "string" ? r.time_zone : null;
    // "Slots Not Available" (a text in place of the list) is a day without times.
    if (!Array.isArray(r.data)) return { times: [], timeZone: zone };
    return { times: r.data.filter((t): t is string => typeof t === "string"), timeZone: zone };
  }

  /** POST appointment (form-data). */
  book = async (form: Record<string, string>) => this.appointmentOf(await this.call("POST", "appointment", form));
  /** GET getappointment?booking_id=. */
  appointment = async (bookingId: string) => this.appointmentOf(await this.call("GET", "getappointment", { booking_id: bookingId }));
  /** POST updateappointment: action `cancel` (also `completed`, `noshow`, which a customer never sends). */
  cancel = async (bookingId: string) => this.call("POST", "updateappointment", { booking_id: bookingId, action: "cancel" });
  /** POST rescheduleappointment: the same booking id at `start_time` (dd-MMM-yyyy HH:mm:ss), optionally with another staff member. */
  reschedule = async (form: Record<string, string>) => this.appointmentOf(await this.call("POST", "rescheduleappointment", form));

  /** POST fetchappointment with filters: the first page (up to 100) of the matching appointments. */
  async find(form: Record<string, string>): Promise<ZohoAppointment[]> {
    const r = await this.call("POST", "fetchappointment", { ...form, per_page: "100" });
    const list = record(r) ? r.response : null;
    if (!Array.isArray(list)) throw broken("list of appointments");
    return list.filter((a): a is ZohoAppointment => record(a) && typeof a.booking_id === "string");
  }

  private appointmentOf(r: unknown): ZohoAppointment {
    if (!record(r) || typeof r.booking_id !== "string" || !/^[#A-Za-z0-9_-]{1,40}$/.test(r.booking_id) || typeof r.status !== "string") throw broken("appointment");
    return r as ZohoAppointment;
  }
}

// The fields this adapter reads, as documented.
export type ZohoWorkspace = { id: string; name: string; embed_url?: string };
export type ZohoService = {
  id: string;
  name: string;
  /** "30 mins". */
  duration?: string;
  buffertime?: string;
  /** A number or a text, in the currency's major unit. */
  price?: number | string;
  currency?: string;
  /** APPOINTMENT, RESOURCE, CLASS or COLLECTIVE. */
  service_type?: string;
  assigned_staffs?: string[];
  let_customer_select_staff?: boolean;
  description?: string;
  embed_url?: string;
  assigned_workspace?: string;
};
export type ZohoStaff = { id: string; name: string; designation?: string; assigned_services?: string[]; assigned_workspaces?: string[] };
export type ZohoAppointment = {
  booking_id: string;
  status: string;
  service_id?: string;
  staff_id?: string;
  /** "28-May-2019 13:00:00", in `time_zone`. */
  start_time?: string;
  end_time?: string;
  /** "2023-07-24T08:00:00+00:00" (the list's answer). */
  iso_start_time?: string;
  iso_end_time?: string;
  time_zone?: string;
  /** "30 mins". */
  duration?: string;
  notes?: string;
  customer_email?: string;
};
