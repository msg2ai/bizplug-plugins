/**
 * Dentally NexGen API client (https://docs.api.dentally.com, contract version 2026-01-01, its OpenAPI description
 * `nexgen.json`), one per connection.
 *
 * Access (docs: Authentication): OAuth 2.0 client credentials. `POST {api}/oauth/token` with JSON `grant_type`,
 * `client_id`, `client_secret` and `audience` (the API's origin) answers a JWT `access_token` valid 24 hours
 * (`expires_in`). Every call then sends `Authorization: Bearer <jwt>`, `X-Practice-Id: <practice uuid>` and
 * `Dentally-API-Version: 2026-01-01`. Credentials are not self-service: Dentally issues them to a partner product
 * (a practice subscribes to it) or to a practice in its Practice Integration Program.
 *
 * Lists are cursor-paginated (`limit` 1 to 100, `meta.cursor`); errors are RFC 7807 Problem Details; field names
 * are snake_case, ids UUID strings, times UTC ISO 8601. Rate limits: 10 requests a second per product and practice,
 * hourly quotas set at onboarding (429).
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** The dated revision every call pins (docs: Versioning). */
export const API_VERSION = "2026-01-01";

/** An answer Dentally refused (400, 404, 409, 422 and other 4xx but 401, 403 and 429) that the caller must judge. */
export class DentallyError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Dentally answered ${status}`);
    this.status = status;
  }
}

/** BizPlug waits 8 seconds for a read call; an appointment is given longer. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 10_000;
/** Pages read at most for one list (100 records each). */
const MAX_PAGES = 10;
const RECONNECT = "Dentally refused this connection's access (its credentials, or the practice's subscription or scopes); connect again once Dentally has granted it.";

export type Credentials = { clientId: string; clientSecret: string };
/** Where access tokens are kept between calls: app.ts gives the kit's sealed store. */
export type TokenShelf = { read: (c: Credentials) => Promise<string | null>; write: (c: Credentials, token: string, ttlMs: number) => Promise<void> };

/** Asks Dentally for a new access token. Bad credentials are `unauthorized`. */
export async function requestToken(api: string, audience: string, c: Credentials, fetchImpl: FetchLike): Promise<{ token: string; ttlMs: number }> {
  let res: Response;
  try {
    res = await fetchImpl(`${api}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret, audience }),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Dentally's token endpoint did not answer in time.");
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", "Dentally refused the client id and secret.");
  if (res.status === 429) throw new AdapterError("upstream_unavailable", "Dentally's rate limit was reached; try again shortly.", 30);
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Dentally's token endpoint answered ${res.status}.`);
  const j = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown; token_type?: unknown } | null;
  if (!j || typeof j.access_token !== "string" || !/^[\x21-\x7e]{10,4096}$/.test(j.access_token)) throw new AdapterError("upstream_unavailable", "Dentally's token was not in the documented form.");
  const seconds = typeof j.expires_in === "number" && j.expires_in > 0 ? j.expires_in : 86_400;
  // Renewed five minutes before it ends, so a call never carries a token that ends on the way.
  return { token: j.access_token, ttlMs: Math.max(60_000, (seconds - 300) * 1000) };
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Dentally's ${what} was not in the documented form.`);
const str = (v: unknown) => (typeof v === "string" ? v : null);

export class DentallyClient {
  private readonly api: string;
  private readonly practiceId: string;
  private readonly fetchImpl: FetchLike;
  private readonly token: (renew: boolean) => Promise<string>;

  constructor(deps: { api: string; fetch: FetchLike }, practiceId: string, token: (renew: boolean) => Promise<string>) {
    this.api = deps.api;
    this.fetchImpl = deps.fetch;
    this.practiceId = practiceId;
    this.token = token;
  }

  /** One call; a token Dentally refused (401: it ended early) is renewed once. */
  async call<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, renewed = false): Promise<T> {
    const token = await this.token(renewed);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-practice-id": this.practiceId,
          "dentally-api-version": API_VERSION,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Dentally did not answer in time.");
    }
    if (res.status === 401 && !renewed) return this.call<T>(method, path, body, true);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) {
      const after = Number(res.headers.get("ratelimit-reset"));
      throw new AdapterError("upstream_unavailable", "Dentally's rate limit was reached; try again shortly.", Number.isFinite(after) && after > 0 && after < 3600 ? Math.ceil(after) : 30);
    }
    if (res.status >= 500 || res.status < 200 || (res.status >= 300 && res.status < 400)) throw new AdapterError("upstream_unavailable", `Dentally answered ${res.status}.`);
    if (res.status >= 400) throw new DentallyError(res.status);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    try {
      return (text ? JSON.parse(text) : null) as T;
    } catch {
      throw new AdapterError("upstream_unavailable", "Dentally's answer was not JSON.");
    }
  }

  private async one(path: string, what: string): Promise<Record<string, unknown>> {
    const r = await this.call<{ data?: unknown }>("GET", path);
    if (!record(r) || !record(r.data)) throw broken(what);
    return r.data;
  }

  /** Every record of a list, following `meta.cursor`, at most MAX_PAGES pages of 100. */
  private async all(path: string, query: Record<string, string | string[]>, what: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ limit: "100" });
      for (const [k, v] of Object.entries(query)) for (const one of Array.isArray(v) ? v : [v]) q.append(k, one);
      if (cursor) q.set("cursor", cursor);
      const r = await this.call<{ data?: unknown; meta?: { cursor?: unknown } }>("GET", `${path}?${q}`);
      if (!record(r) || !Array.isArray(r.data)) throw broken(what);
      out.push(...r.data.filter(record));
      cursor = record(r.meta) && typeof r.meta.cursor === "string" && r.meta.cursor ? r.meta.cursor : null;
      if (!cursor) break;
    }
    return out;
  }

  /** GET /practice (scope site:read): the practice the X-Practice-Id names. */
  async practice(): Promise<Practice> {
    const d = await this.one("/practice", "practice");
    if (typeof d.id !== "string" || typeof d.name !== "string" || typeof d.time_zone !== "string") throw broken("practice");
    return { id: d.id, name: d.name, time_zone: d.time_zone, country_code: str(d.country_code), currency_code: str(d.currency_code), address: record(d.address) ? (d.address as Address) : null, contact_details: record(d.contact_details) ? (d.contact_details as Contact) : null };
  }

  /** GET /sites (scope site:read). */
  async sites(): Promise<Site[]> {
    return (await this.all("/sites", {}, "sites"))
      .filter((s) => typeof s.id === "string" && typeof s.name === "string")
      .map((s) => ({ id: s.id as string, name: s.name as string, address: record(s.address) ? (s.address as Address) : null, contact_details: record(s.contact_details) ? (s.contact_details as Contact) : null, opening_hours: Array.isArray(s.opening_hours) ? (s.opening_hours.filter(record) as OpeningHours[]) : [] }));
  }

  /** GET /practitioners?is_active=true[&site_id=] (scope practitioner:read). */
  async practitioners(siteId?: string): Promise<Practitioner[]> {
    return (await this.all("/practitioners", { is_active: "true", ...(siteId ? { site_id: siteId } : {}) }, "practitioners"))
      .filter((p) => typeof p.id === "string")
      .map((p) => ({ id: p.id as string, name: str(p.name), site_id: str(p.site_id), role: str(p.role) }));
  }

  /** GET /appointment_reasons?is_active=true (scope appointment:read). */
  async reasons(): Promise<Reason[]> {
    return (await this.all("/appointment_reasons", { is_active: "true" }, "appointment reasons"))
      .filter((r) => typeof r.id === "string" && typeof r.name === "string" && r.is_active !== false)
      .map((r) => ({ id: r.id as string, name: r.name as string }));
  }

  /** GET /appointment_cancellation_reasons?is_active=true (scope appointment:read). */
  async cancellationReasons(): Promise<CancellationReason[]> {
    return (await this.all("/appointment_cancellation_reasons", { is_active: "true" }, "cancellation reasons"))
      .filter((r) => typeof r.id === "string" && typeof r.name === "string" && r.is_active !== false)
      .map((r) => ({ id: r.id as string, name: r.name as string, type: str(r.type) }));
  }

  /**
   * GET /practitioners/availabilities (scope practitioner:availability:read): the free slots of the practitioners
   * from `dateFrom` to `dateTo` (inclusive dates, today or later, at most a week apart).
   */
  async availabilities(practitionerIds: string[], dateFrom: string, dateTo: string): Promise<Availability[]> {
    return (await this.all("/practitioners/availabilities", { date_from: dateFrom, date_to: dateTo, "practitioner_ids[]": practitionerIds }, "availabilities"))
      .map((a) => ({ start: Date.parse(String(a.start_time)), finish: Date.parse(String(a.finish_time)), practitioner_id: str(a.practitioner_id) }))
      .filter((a): a is Availability => !Number.isNaN(a.start) && !Number.isNaN(a.finish) && a.finish > a.start && typeof a.practitioner_id === "string");
  }

  /** GET /patients/search?email_address= (scope patient:read): a case-insensitive prefix match, filtered by the caller. */
  async patientsByEmail(email: string): Promise<Patient[]> {
    const q = new URLSearchParams({ email_address: email, limit: "100" });
    const r = await this.call<{ data?: unknown }>("GET", `/patients/search?${q}`);
    if (!record(r) || !Array.isArray(r.data)) throw broken("patients");
    return r.data.filter(record).filter((p) => typeof p.id === "string").map((p) => ({ id: p.id as string, first_name: str(p.first_name), last_name: str(p.last_name), preferred_name: str(p.preferred_name), email_address: str(p.email_address), is_active: p.is_active as boolean | null | undefined, is_appointment_booking_prevented: p.is_appointment_booking_prevented as boolean | null | undefined }));
  }

  /** POST /appointments (scope appointment:write): made `Pending`. */
  async createAppointment(b: { patient_id: string; practitioner_id: string; start_time: string; duration_minutes: number; reason_id: string; notes?: string }): Promise<Appointment> {
    const r = await this.call<{ data?: unknown }>("POST", "/appointments", b);
    return appointmentOf(record(r) ? r.data : null);
  }

  /** GET /appointments/{id}. */
  appointment = async (id: string) => appointmentOf((await this.call<{ data?: unknown }>("GET", `/appointments/${encodeURIComponent(id)}`))?.data);

  /** GET /appointments with filters (`patient_id`, `practitioner_id`, `start_time_from`, `start_time_to`). */
  async appointments(filters: Record<string, string>): Promise<Appointment[]> {
    const rows = await this.all("/appointments", filters, "appointments");
    const out: Appointment[] = [];
    for (const r of rows) {
      try {
        out.push(appointmentOf(r));
      } catch {
        // One record not in the documented form is not ours to read.
      }
    }
    return out;
  }

  /** PATCH /appointments/{id} with a new `start_time`. */
  move = async (id: string, startTime: string) => appointmentOf((await this.call<{ data?: unknown }>("PATCH", `/appointments/${encodeURIComponent(id)}`, { start_time: startTime }))?.data);

  /** POST /appointments/{id}/cancel: 204. */
  cancel = (id: string, reasonId: string) => this.call<void>("POST", `/appointments/${encodeURIComponent(id)}/cancel`, { cancellation_reason_id: reasonId });
}

const STATES = ["Pending", "Confirmed", "Arrived", "In surgery", "Completed", "Cancelled", "Did not attend"] as const;

/** An appointment as documented: a UUID id, real times, a known state. */
export function appointmentOf(d: unknown): Appointment {
  if (!record(d) || typeof d.id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(d.id)) throw broken("appointment");
  const start = Date.parse(String(d.start_time));
  const finish = Date.parse(String(d.finish_time));
  if (Number.isNaN(start) || Number.isNaN(finish) || finish <= start) throw broken("appointment");
  const state = (STATES as readonly string[]).includes(String(d.state)) ? (d.state as AppointmentState) : null;
  return {
    id: d.id,
    start,
    finish,
    state,
    reason_id: record(d.reason) ? str(d.reason.id) : null,
    practitioner_id: record(d.practitioner) ? str(d.practitioner.id) : null,
    patient_id: record(d.patient) ? str(d.patient.id) : null,
    notes: str(d.notes),
    updated_at: str(d.updated_at),
  };
}

// The fields this adapter reads, as documented (nexgen.json, 2026-01-01).
export type Address = { address_line_1?: string | null; address_line_2?: string | null; address_line_3?: string | null; locality?: string | null; administrative_area?: string | null; postal_code?: string | null };
export type Contact = { email_address?: string | null; phone_number?: string | null; website_url?: string | null };
export type OpeningHours = { weekday?: string; open_at?: string | null; close_at?: string | null };
export type Practice = { id: string; name: string; time_zone: string; country_code: string | null; currency_code: string | null; address: Address | null; contact_details: Contact | null };
export type Site = { id: string; name: string; address: Address | null; contact_details: Contact | null; opening_hours: OpeningHours[] };
export type Practitioner = { id: string; name: string | null; site_id: string | null; role: string | null };
export type Reason = { id: string; name: string };
export type CancellationReason = { id: string; name: string; type: string | null };
/** `start` and `finish` in milliseconds. */
export type Availability = { start: number; finish: number; practitioner_id: string };
export type Patient = { id: string; first_name: string | null; last_name: string | null; preferred_name: string | null; email_address: string | null; is_active?: boolean | null; is_appointment_booking_prevented?: boolean | null };
export type AppointmentState = (typeof STATES)[number];
export type Appointment = { id: string; start: number; finish: number; state: AppointmentState | null; reason_id: string | null; practitioner_id: string | null; patient_id: string | null; notes: string | null; updated_at: string | null };
