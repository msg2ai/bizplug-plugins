/**
 * The client for Luma's public API: the one file that is all about Luma. Each method is one question the adapter
 * asks, with the page of Luma's API reference (https://docs.luma.com/reference) that says so.
 *
 *   Base: https://public-api.luma.com   Authentication: header `x-luma-api-key` (a Luma Plus calendar's API key)
 *   GET  /v1/api-keys/get-self          { id, name, scope: { type: "calendar", calendar } | { type: "organization", ... },
 *                                         calendar: { id, name, is_personal } | null, ... }          (Get API Key)
 *   GET  /v1/calendars/events/list      ?after&before&sort_column=start_at&sort_direction&pagination_limit&pagination_cursor
 *                                       { entries: [Event], has_more, next_cursor? }                    (List Events)
 *                                       An entry: id (evt-...), name, start_at, end_at, timezone, url, visibility,
 *                                       registration_open, require_approval, geo_address_json, location_type, ...
 *   GET  /v1/events/guests/get          ?event_id&id (a guest id, a ticket key, a guest key or the guest's email)
 *                                       { id, user_email, approval_status, ... }                          (Get Guest)
 *                                       approval_status: approved | session | pending_approval | invited | declined | waitlist
 *   POST /v1/events/guests/add          { event_id, guests: [ { email, name } ], approval_status: "pending_approval" }
 *                                       { skipped: [ { email } ] }                                        (Add Guests)
 *
 * Not documented by Luma, and to verify against a live calendar: what Get Guest answers for an email that is not a
 * guest (taken here as any 404, or a 400 that names no other problem), and whether `session` is a registered state.
 * Rate limit: 200 requests a minute per calendar key.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a request, and the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Luma refused the saved API key; connect the calendar again.";
/** Pages of events read at most for one answer: 4 × 50 events. */
const MAX_PAGES = 4;

export type Calendar = { id: string; name: string };
export type LumaEvent = {
  id: string;
  name: string;
  start_at: string;
  end_at?: string;
  url?: string;
  visibility?: string;
  registration_open: boolean;
  location?: string;
};
export type GuestStatus = "approved" | "session" | "pending_approval" | "invited" | "declined" | "waitlist";
export type Guest = { id: string; email: string; status: GuestStatus };

/** Luma answered and said no (a 4xx other than 401 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Luma refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** An answer that is not what the documentation says is never guessed at: the call fails. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Luma's ${what} was not in the documented form.`);
const STATUSES: GuestStatus[] = ["approved", "session", "pending_approval", "invited", "declined", "waitlist"];

/** Where an event is, as a person reads it: the full address, else the city, else "Online" for a virtual one. */
function placeOf(e: Record<string, unknown>): string | undefined {
  const geo = record(e.geo_address_json) ? e.geo_address_json : {};
  return text(geo.full_address) ?? text(geo.city_state) ?? text(geo.address) ?? (e.location_type === "online" ? "Online" : undefined);
}

export type SystemDeps = { api: string; fetch: FetchLike };

export class LumaClient {
  private readonly deps: SystemDeps;
  private readonly apiKey: string;
  constructor(deps: SystemDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One call: the answer as JSON; or Luma said no and did nothing (`unauthorized` for 401, Refused for another 4xx,
   * a 429 as `upstream_unavailable` with a minute to wait); or it is not known what it did (no answer, a 5xx).
   */
  private async call(method: "GET" | "POST", path: string, query?: URLSearchParams, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}${query ? `?${query}` : ""}`, {
        method,
        headers: { "x-luma-api-key": this.apiKey, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the calendar's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Luma did not answer in time.");
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    // Luma locks a key out for a minute once its limit is reached (Rate Limits).
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Luma's rate limit was reached; try again in a minute.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Luma answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Luma's answer was not JSON.");
    }
  }

  /**
   * The calendar this key acts on (Get API Key). Null for an organization's key: it spans several calendars, and the
   * adapter serves one.
   */
  async calendar(): Promise<Calendar | null> {
    const r = await this.call("GET", "/v1/api-keys/get-self");
    if (!record(r) || !record(r.scope) || typeof r.scope.type !== "string") throw broken("API key");
    if (r.scope.type !== "calendar") return null;
    const c = record(r.calendar) ? r.calendar : record(r.scope.calendar) ? r.scope.calendar : null;
    if (!c || typeof c.id !== "string" || typeof c.name !== "string") throw broken("calendar");
    return { id: c.id, name: c.name };
  }

  /**
   * The events this calendar manages that end after `after` (an ISO date-time), soonest first (List Events). An
   * entry without an id, a name or a start is left out; at most MAX_PAGES pages are read.
   */
  async events(after: string): Promise<LumaEvent[]> {
    const out: LumaEvent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ after, sort_column: "start_at", sort_direction: "asc", pagination_limit: "50" });
      if (cursor) q.set("pagination_cursor", cursor);
      const r = await this.call("GET", "/v1/calendars/events/list", q);
      if (!record(r) || !Array.isArray(r.entries) || typeof r.has_more !== "boolean") throw broken("list of events");
      for (const e of r.entries) {
        if (!record(e) || e.platform === "external" || typeof e.id !== "string" || typeof e.name !== "string" || typeof e.start_at !== "string") continue;
        out.push({
          id: e.id,
          name: e.name,
          start_at: e.start_at,
          ...(text(e.end_at) ? { end_at: text(e.end_at) } : {}),
          ...(text(e.url) ? { url: text(e.url) } : {}),
          ...(text(e.visibility) ? { visibility: text(e.visibility) } : {}),
          registration_open: e.registration_open === true,
          ...(placeOf(e) ? { location: placeOf(e) } : {}),
        });
      }
      cursor = text(r.next_cursor);
      if (!r.has_more || !cursor) break;
    }
    return out;
  }

  /** The guest of an event with this email, or null when there is none (Get Guest, by email in `id`). */
  async guest(eventId: string, email: string): Promise<Guest | null> {
    let r: unknown;
    try {
      r = await this.call("GET", "/v1/events/guests/get", new URLSearchParams({ event_id: eventId, id: email }));
    } catch (e) {
      // Not documented: a guest that is not there is taken as a 404 or a 400.
      if (e instanceof Refused && (e.answered === 404 || e.answered === 400)) return null;
      throw e;
    }
    if (!record(r)) throw broken("guest");
    const g = record(r.guest) ? r.guest : r;
    if (typeof g.id !== "string" || typeof g.user_email !== "string" || !STATUSES.includes(g.approval_status as GuestStatus)) throw broken("guest");
    return { id: g.id, email: g.user_email, status: g.approval_status as GuestStatus };
  }

  /**
   * Adds one person to an event as pending approval, for the host to approve or decline in Luma (Add Guests). False
   * when Luma skipped them (they unsubscribed from the calendar, or there is a block between them and the host).
   */
  async addPending(eventId: string, guest: { email: string; name: string }): Promise<boolean> {
    const r = await this.call("POST", "/v1/events/guests/add", undefined, {
      event_id: eventId,
      guests: [{ email: guest.email, name: guest.name }],
      approval_status: "pending_approval",
    });
    if (!record(r) || !Array.isArray(r.skipped)) throw broken("answer to adding a guest");
    const asked = guest.email.trim().toLowerCase();
    return !r.skipped.some((s) => record(s) && typeof s.email === "string" && s.email.trim().toLowerCase() === asked);
  }
}
