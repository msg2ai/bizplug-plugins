/**
 * HubSpot API client for the meetings scheduler (https://developers.hubspot.com/docs/api-reference/latest/meetings/scheduler/guide),
 * one per connection.
 *
 * Access is the business's own token, sent as `Authorization: Bearer`: a service key (Development > Keys > Service
 * keys), a legacy private app's access token (those that exist keep working; new ones cannot be created since
 * October 2026), or a project app's static token. All three are bearer tokens to the same REST API. Nothing renews
 * them, so a refused token ends the connection.
 *
 * Paths carry the API version: the scheduler and the CRM at `2026-09` (the latest dated version, December 2026), the
 * account details at `2026-09`. Field names and types are the documented ones (the guide and the OpenAPI block of each
 * reference page). Rate limit for privately distributed apps and service keys: 100 to 190 requests per 10 seconds,
 * by the account's tier.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

export const VERSION = "2026-09";

/** An answer HubSpot refused (4xx other than 401, 403 and 429) that the contract has no word for; the caller decides. */
export class HubspotError extends Error {
  readonly status: number;
  /** HubSpot's own error `category` (`VALIDATION_ERROR`), never its message: that may repeat what a customer typed. */
  readonly category: string;
  constructor(status: number, category: string) {
    super(`HubSpot answered ${status}`);
    this.status = status;
    this.category = category;
  }
}

/** BizPlug waits 8 seconds for a read call: two of these fit. A booking is given longer: HubSpot writes the calendar event first. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "HubSpot refused the saved access token, or it lacks a scope this adapter needs; make a new service key (README: scopes) and connect again.";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export class HubspotClient {
  private readonly api: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, token: string, fetchImpl: FetchLike) {
    this.api = api;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /** One API call. Throws HubspotError for a refusal the caller must judge, AdapterError for anything the contract can say. */
  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(path.includes("/book") && method === "POST" ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "HubSpot did not answer in time.");
    }
    const answer = await bodyOf(res);
    if (res.ok) {
      if (!isObj(answer)) throw new AdapterError("upstream_unavailable", "HubSpot's answer was not in the documented form.");
      return answer as T;
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new AdapterError("upstream_unavailable", "HubSpot's rate limit was reached; try again shortly.", Number.isFinite(after) && after > 0 ? Math.min(after, 60) : 10);
    }
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `HubSpot answered ${res.status}.`);
    const category = isObj(answer) && typeof answer.category === "string" ? answer.category.slice(0, 60) : "unknown";
    throw new HubspotError(res.status, category);
  }

  /** GET /account-info/2026-09/details: the account (portal) id, name, time zone and currency. Any token may read it. */
  async account(): Promise<HsAccount> {
    const a = await this.call<HsAccount>("GET", `/account-info/${VERSION}/details`);
    if (typeof a.portalId !== "number" || typeof a.timeZone !== "string") throw new AdapterError("upstream_unavailable", "HubSpot's account details were not in the documented form.");
    return a;
  }

  /** GET /scheduler/2026-09/meetings/meeting-links: every scheduling page of the account (scope scheduler.meetings.meeting-link.read), up to 500. */
  async meetingLinks(): Promise<HsLink[]> {
    const out: HsLink[] = [];
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ limit: "100", ...(after ? { after } : {}) });
      const r = await this.call<{ results?: unknown; paging?: { next?: { after?: string } } }>("GET", `/scheduler/${VERSION}/meetings/meeting-links?${q}`);
      if (!Array.isArray(r.results)) throw new AdapterError("upstream_unavailable", "HubSpot's meeting links were not in the documented form.");
      for (const l of r.results) if (isObj(l) && typeof l.id === "string" && typeof l.slug === "string") out.push(l as HsLink);
      after = r.paging?.next?.after;
      if (!after) break;
    }
    return out;
  }

  /** GET /scheduler/2026-09/meetings/meeting-links/book/{slug}?timezone=..: a scheduling page's settings, form and this month's times. */
  async bookingInfo(slug: string, timeZone: string): Promise<HsBookingInfo> {
    const r = await this.call<HsBookingInfo>("GET", `/scheduler/${VERSION}/meetings/meeting-links/book/${encodeURIComponent(slug)}?${new URLSearchParams({ timezone: timeZone })}`);
    if (!isObj(r.customParams) || !Array.isArray(r.customParams.durations)) throw new AdapterError("upstream_unavailable", "HubSpot's booking information was not in the documented form.");
    return r;
  }

  /**
   * GET /scheduler/2026-09/meetings/meeting-links/book/availability-page/{slug}?timezone=..&monthOffset=..: the open
   * times of one month (the current month in `timeZone`, or `monthOffset` months later), by duration in milliseconds.
   */
  async availability(slug: string, timeZone: string, monthOffset: number): Promise<HsLinkAvailability> {
    const q = new URLSearchParams({ timezone: timeZone, ...(monthOffset ? { monthOffset: String(monthOffset) } : {}) });
    const r = await this.call<{ linkAvailability?: HsLinkAvailability }>("GET", `/scheduler/${VERSION}/meetings/meeting-links/book/availability-page/${encodeURIComponent(slug)}?${q}`);
    if (!isObj(r.linkAvailability) || !isObj(r.linkAvailability.linkAvailabilityByDuration)) throw new AdapterError("upstream_unavailable", "HubSpot's availability was not in the documented form.");
    return r.linkAvailability;
  }

  /** POST /scheduler/2026-09/meetings/meeting-links/book: books a time on a scheduling page (a CRM write scope, such as crm.objects.contacts.write). */
  async book(b: HsBooking): Promise<HsBooked> {
    return this.call<HsBooked>("POST", `/scheduler/${VERSION}/meetings/meeting-links/book`, b);
  }

  /** POST /crm/objects/2026-09/contacts/search: the contact with this email, if any (scope crm.objects.contacts.read). */
  async contactByEmail(email: string): Promise<string | null> {
    const r = await this.call<{ results?: { id?: string }[] }>("POST", `/crm/objects/${VERSION}/contacts/search`, {
      filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }],
      properties: ["email"],
      limit: 1,
    });
    const id = Array.isArray(r.results) ? r.results[0]?.id : undefined;
    return typeof id === "string" ? id : null;
  }

  /**
   * POST /crm/objects/2026-09/meetings/search: the CRM meeting of a contact that starts at `startMs` (to the second),
   * with its outcome. A booking through a scheduling page logs one on the contact (README: To verify).
   */
  async meetingAt(contactId: string, startMs: number): Promise<HsMeeting | null> {
    const r = await this.call<{ results?: HsMeeting[] }>("POST", `/crm/objects/${VERSION}/meetings/search`, {
      filterGroups: [
        {
          filters: [
            { propertyName: "associations.contact", operator: "EQ", value: contactId },
            { propertyName: "hs_meeting_start_time", operator: "GTE", value: String(startMs - 1000) },
            { propertyName: "hs_meeting_start_time", operator: "LTE", value: String(startMs + 1000) },
          ],
        },
      ],
      properties: ["hs_meeting_outcome", "hs_meeting_start_time", "hs_meeting_end_time", "hs_lastmodifieddate"],
      limit: 10,
    });
    const list = Array.isArray(r.results) ? r.results.filter((m) => isObj(m) && typeof m.id === "string") : [];
    return list[0] ?? null;
  }
}

// The fields this adapter reads, as documented.
export type HsAccount = { portalId: number; portalName?: string; timeZone: string; companyCurrency?: string; uiDomain?: string; dataHostingLocation?: string };
export type HsLinkType = "PERSONAL_LINK" | "GROUP_CALENDAR" | "ROUND_ROBIN_CALENDAR";
export type HsLink = { id: string; slug: string; link: string; name?: string; type: HsLinkType; organizerUserId: string; userIdsOfLinkMembers?: string[]; defaultLink: boolean; paymentLinkId?: string };
export type HsFormField = { name?: string; label?: string; fieldType?: string; type?: string; isRequired?: boolean; isCustom?: boolean };
export type HsLegalConsentOptions = { processingConsentType?: "IMPLICIT" | "REQUIRED_CHECKBOX"; communicationConsentCheckboxes?: { communicationTypeId?: string; label?: string; required?: boolean }[] };
export type HsRange = { start: number; end: number };
export type HsSlot = { startMillisUtc: number; endMillisUtc: number };
export type HsLinkAvailability = { linkAvailabilityByDuration: Record<string, { meetingDurationMillis?: number; availabilities?: HsSlot[] }>; hasMore?: boolean };
export type HsBookingInfo = {
  linkId?: string;
  isOffline?: boolean;
  linkType?: HsLinkType;
  customParams: {
    durations: number[];
    formFields?: HsFormField[];
    legalConsentEnabled?: boolean;
    legalConsentOptions?: HsLegalConsentOptions;
    availability?: Record<string, HsRange[]>;
    meetingBufferTime?: number;
    startTimeIncrementMinutes?: string;
    weeksToAdvertise?: number;
    location?: string;
    locale?: string;
  };
  allUsersBusyTimes?: { isOffline?: boolean; meetingsUser?: { userId?: string; userProfile?: { fullName?: string } } }[];
  brandingMetadata?: { companyName?: string | null; companyDomain?: string | null; companyAddressLine1?: string | null; companyAddressLine2?: string | null; companyCity?: string | null; companyState?: string | null; companyZip?: string | null; companyCountry?: string | null };
  linkAvailability?: HsLinkAvailability;
};
export type HsBooking = {
  slug: string;
  firstName: string;
  lastName: string;
  email: string;
  /** Unix milliseconds (the guide; README: To verify). */
  startTime: number;
  /** Milliseconds. */
  duration: number;
  guestEmails: string[];
  timezone: string;
  locale?: string;
  likelyAvailableUserIds: string[];
  formFields: { name: string; value: string }[];
  legalConsentResponses: { communicationTypeId: string; consented: boolean }[];
};
export type HsBooked = { calendarEventId?: string; start: string; end: string; duration?: number; contactId?: string; bookingTimezone?: string; isOffline?: boolean; subject?: string };
export type HsMeeting = { id: string; properties?: { hs_meeting_outcome?: string | null; hs_meeting_start_time?: string | null; hs_meeting_end_time?: string | null; hs_lastmodifieddate?: string | null } };
