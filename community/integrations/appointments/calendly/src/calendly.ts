/**
 * Calendly API v2 client (https://developer.calendly.com/api-docs), one per connection.
 *
 * Access is the business's own personal access token (Calendly: Integrations & apps > API and webhooks), sent as
 * `Authorization: Bearer`. Nothing renews it, so a refused token ends the connection. Field names and types are the
 * documented ones: Calendly's published OpenAPI file (calendly.stoplight.io, "reference/calendly-api/openapi.yaml",
 * read December 2026). Every resource is named by its full URI (`https://api.calendly.com/event_types/<uuid>`).
 *
 *   GET  /users/me                                         the token's user: uri, name, timezone, scheduling_url
 *   GET  /event_types?user=<uri>&active=true&count=100     the user's event types (page_token pagination)
 *   GET  /event_type_available_times?event_type=&start_time=&end_time=
 *                                                          open start times; start not in the past, at most 31 days
 *   POST /invitees                                         the Scheduling API: books a time (201 { resource: Invitee })
 *   GET  /scheduled_events?user=&invitee_email=&min_start_time=&max_start_time=
 *   GET  /scheduled_events/{uuid}                          an event: status active / canceled
 *   GET  /scheduled_events/{uuid}/invitees?email=          its invitees (tracking, rescheduled, no_show)
 *   GET  /scheduled_events/{uuid}/invitees/{invitee_uuid}
 *   POST /scheduled_events/{uuid}/cancellation             { reason }; 403 "Event in the past", "Event is already canceled"
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An answer Calendly refused (400, 403 other than a scope, 404, 409) that the caller must judge. */
export class CalendlyError extends Error {
  readonly status: number;
  /** Calendly's `title` and `message` (documented enums; never the request's own text). */
  readonly title: string;
  readonly detail: string;
  constructor(status: number, title: string, detail: string) {
    super(`Calendly answered ${status}`);
    this.status = status;
    this.title = title;
    this.detail = detail;
  }
}

/** BizPlug waits 8 seconds for a read: two of these fit. A booking is given longer: Calendly writes the host's calendar. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Calendly refused the saved access token; create a new one in Calendly (Integrations & apps > API and webhooks) and connect again.";
const PAGES = 5;

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const broken = (what: string) => new AdapterError("upstream_unavailable", `Calendly's ${what} was not in the documented form.`);
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The last path segment of a Calendly URI: its uuid. */
export const uuidOf = (uri: unknown): string => (typeof uri === "string" ? (/\/([^/?#]+)\/?$/.exec(uri)?.[1] ?? "") : "");

export class CalendlyClient {
  private readonly api: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, token: string, fetchImpl: FetchLike) {
    this.api = api;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /**
   * One API call. Throws CalendlyError for a refusal the caller must judge, AdapterError for anything the contract
   * can say. A 403 that names a missing scope (`required_scopes`) is a connection that must be made again.
   */
  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Calendly did not answer in time.");
    }
    const answer = await bodyOf(res);
    if (res.ok) {
      if (!record(answer)) throw broken("answer");
      return answer as T;
    }
    const a = record(answer) ? answer : {};
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 403 && (Array.isArray(a.required_scopes) || a.title === "Insufficient scope")) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Calendly's rate limit was reached; try again shortly.", 30);
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Calendly answered ${res.status}.`);
    throw new CalendlyError(res.status, typeof a.title === "string" ? a.title.slice(0, 80) : "", typeof a.message === "string" ? a.message.slice(0, 200) : "");
  }

  /** GET /users/me. */
  async me(): Promise<CalUser> {
    const r = await this.call<{ resource?: CalUser }>("GET", "/users/me");
    const u = r.resource;
    if (!u || typeof u.uri !== "string" || typeof u.timezone !== "string") throw broken("user");
    return u;
  }

  /** GET /event_types?user=<uri>&active=true: every page, up to 500 event types. */
  async eventTypes(user: string): Promise<CalEventType[]> {
    const out: CalEventType[] = [];
    let token: string | null = null;
    for (let i = 0; i < PAGES; i++) {
      const q = new URLSearchParams({ user, active: "true", count: "100", ...(token ? { page_token: token } : {}) });
      const r = await this.call<{ collection?: unknown; pagination?: { next_page_token?: string | null } }>("GET", `/event_types?${q}`);
      if (!Array.isArray(r.collection)) throw broken("event types");
      for (const e of r.collection) if (record(e) && typeof e.uri === "string" && typeof e.duration === "number") out.push(e as unknown as CalEventType);
      token = r.pagination?.next_page_token ?? null;
      if (!token) break;
    }
    return out;
  }

  /** GET /event_type_available_times: the open start times of one event type from `start` to `end` (UTC). */
  async availableTimes(eventType: string, start: string, end: string): Promise<CalAvailableTime[]> {
    const q = new URLSearchParams({ event_type: eventType, start_time: start, end_time: end });
    const r = await this.call<{ collection?: unknown }>("GET", `/event_type_available_times?${q}`);
    if (!Array.isArray(r.collection)) throw broken("available times");
    return r.collection.filter((t): t is CalAvailableTime => record(t) && typeof t.start_time === "string");
  }

  /** POST /invitees (the Scheduling API). */
  async book(b: Record<string, unknown>): Promise<CalInvitee> {
    const r = await this.call<{ resource?: CalInvitee }>("POST", "/invitees", b);
    if (!r.resource || typeof r.resource.uri !== "string" || typeof r.resource.event !== "string") throw broken("booking");
    return r.resource;
  }

  /** GET /scheduled_events with filters: the first page of up to 100. */
  async events(filters: Record<string, string>): Promise<CalEvent[]> {
    const r = await this.call<{ collection?: unknown }>("GET", `/scheduled_events?${new URLSearchParams({ ...filters, count: "100" })}`);
    if (!Array.isArray(r.collection)) throw broken("events");
    return r.collection.filter((e): e is CalEvent => record(e) && typeof e.uri === "string");
  }

  /** GET /scheduled_events/{uuid}. */
  async event(uuid: string): Promise<CalEvent> {
    const r = await this.call<{ resource?: CalEvent }>("GET", `/scheduled_events/${encodeURIComponent(uuid)}`);
    if (!r.resource || typeof r.resource.start_time !== "string") throw broken("event");
    return r.resource;
  }

  /** GET /scheduled_events/{uuid}/invitees?email=: the first page. */
  async invitees(uuid: string, email: string): Promise<CalInvitee[]> {
    const r = await this.call<{ collection?: unknown }>("GET", `/scheduled_events/${encodeURIComponent(uuid)}/invitees?${new URLSearchParams({ email, count: "100" })}`);
    if (!Array.isArray(r.collection)) throw broken("invitees");
    return r.collection.filter((x): x is CalInvitee => record(x) && typeof x.uri === "string");
  }

  /** GET /scheduled_events/{uuid}/invitees/{invitee_uuid}. */
  async invitee(event: string, invitee: string): Promise<CalInvitee> {
    const r = await this.call<{ resource?: CalInvitee }>("GET", `/scheduled_events/${encodeURIComponent(event)}/invitees/${encodeURIComponent(invitee)}`);
    if (!r.resource || typeof r.resource.uri !== "string") throw broken("invitee");
    return r.resource;
  }

  /** POST /scheduled_events/{uuid}/cancellation. */
  cancel = (uuid: string, reason: string) => this.call<unknown>("POST", `/scheduled_events/${encodeURIComponent(uuid)}/cancellation`, { reason });
}

// The fields this adapter reads, as documented.
export type CalUser = { uri: string; name?: string | null; slug?: string; email?: string; scheduling_url?: string; timezone: string; current_organization?: string };
export type CalQuestion = { name?: string; type?: "string" | "text" | "phone_number" | "single_select" | "multi_select"; position?: number; enabled?: boolean; required?: boolean };
export type CalLocation = { kind?: string; location?: string; additional_info?: string; phone_number?: string };
export type CalEventType = {
  uri: string;
  name?: string | null;
  active?: boolean;
  slug?: string | null;
  scheduling_url?: string;
  duration: number;
  duration_options?: number[] | null;
  kind?: "solo" | "group";
  pooling_type?: "round_robin" | "collective" | "multi_pool" | null;
  type?: "StandardEventType" | "AdhocEventType";
  description_plain?: string | null;
  secret?: boolean;
  booking_method?: "instant" | "poll";
  custom_questions?: CalQuestion[];
  deleted_at?: string | null;
  locations?: CalLocation[] | null;
  is_paid?: boolean;
};
export type CalAvailableTime = { status?: string; invitees_remaining?: number; start_time: string; scheduling_url?: string };
export type CalTracking = { utm_campaign?: string | null; utm_source?: string | null; utm_medium?: string | null; utm_content?: string | null; utm_term?: string | null; salesforce_uuid?: string | null };
export type CalInvitee = {
  uri: string;
  email?: string;
  status?: "active" | "canceled";
  event: string;
  tracking?: CalTracking | null;
  rescheduled?: boolean;
  new_invitee?: string | null;
  old_invitee?: string | null;
  no_show?: { uri?: string } | null;
  updated_at?: string;
};
export type CalEvent = { uri: string; status?: "active" | "canceled"; start_time: string; end_time: string; event_type?: string; updated_at?: string };
