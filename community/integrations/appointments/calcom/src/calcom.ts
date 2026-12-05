/**
 * Cal.com API v2 client (https://cal.com/docs/api-reference/v2), one per connection.
 *
 * Access is the business's own API key (`cal_live_...`, or `cal_...` in test mode; Settings > Security), sent as
 * `Authorization: Bearer`. Nothing renews it, so a refused key ends the connection. API v2 is versioned per endpoint
 * by the `cal-api-version` header: without it an endpoint answers in an older shape, so every call here names the
 * version its documentation page names (VERSIONS). Field names and types are the documented ones (the OpenAPI block of
 * each reference page, December 2026). Rate limit: 120 requests a minute per API key.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** The `cal-api-version` each endpoint's reference page requires. `/v2/me` takes none. */
export const VERSIONS = {
  eventTypes: "2026-06-12",
  slots: "2024-09-04",
  schedules: "2024-06-11",
  /** Create, get, cancel and reschedule a booking. */
  booking: "2026-02-25",
  /** List bookings (cursor pagination). */
  bookings: "2026-05-01",
} as const;

/** An answer Cal.com refused (4xx other than 401, 403 and 429) that the contract has no word for; the caller decides. */
export class CalcomError extends Error {
  readonly status: number;
  /** Cal.com's own error code (`BadRequestException`), never its message: that may repeat what a customer typed. */
  readonly code: string;
  constructor(status: number, code: string) {
    super(`Cal.com answered ${status}`);
    this.status = status;
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read call: two of these fit. A booking is given longer: Cal.com writes it to the host's calendar first. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Cal.com refused the saved API key; create a new one in Cal.com (Settings > Security) and connect again.";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Cal.com's `{ status: "success", data }` envelope, or a 503: a shape the docs do not describe is not guessed at. */
function dataOf<T>(r: unknown): T {
  const o = r as { status?: unknown; data?: unknown } | null;
  if (!o || o.status !== "success" || o.data === undefined) throw new AdapterError("upstream_unavailable", "Cal.com's answer was not in the documented form.");
  return o.data as T;
}

export class CalcomClient {
  private readonly api: string;
  private readonly key: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, key: string, fetchImpl: FetchLike) {
    this.api = api;
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  /** One API call. Throws CalcomError for a refusal the caller must judge, AdapterError for anything the contract can say. */
  async call<T>(method: "GET" | "POST", path: string, version: string | null, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.key}`,
          accept: "application/json",
          ...(version ? { "cal-api-version": version } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Cal.com did not answer in time.");
    }
    const answer = await bodyOf(res);
    if (res.ok) return dataOf<T>(answer);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Cal.com's rate limit was reached; try again shortly.", 30);
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Cal.com answered ${res.status}.`);
    const code = (answer as { error?: { code?: unknown } } | null)?.error?.code;
    throw new CalcomError(res.status, typeof code === "string" ? code.slice(0, 60) : "unknown");
  }

  /** GET /v2/me: the key's user, with its time zone. */
  async me(): Promise<CalMe> {
    const me = await this.call<CalMe>("GET", "/me", null);
    if (!me || typeof me.id !== "number" || typeof me.timeZone !== "string") throw new AdapterError("upstream_unavailable", "Cal.com's profile was not in the documented form.");
    return me;
  }

  /** GET /v2/event-types with the key alone: the key's own event types, hidden ones included. */
  async eventTypes(): Promise<CalEventType[]> {
    const list = await this.call<CalEventType[]>("GET", "/event-types", VERSIONS.eventTypes);
    if (!Array.isArray(list)) throw new AdapterError("upstream_unavailable", "Cal.com's event types were not in the documented form.");
    return list.filter((e) => e && typeof e.id === "number" && typeof e.lengthInMinutes === "number");
  }

  /** GET /v2/schedules/default: the user's default working hours, or null when there is none. */
  defaultSchedule = () => this.call<CalSchedule | null>("GET", "/schedules/default", VERSIONS.schedules);

  /**
   * GET /v2/slots with `format=range`: the open times of one event type from `start` to `end` (UTC date-times), grouped
   * by date in `timeZone`. `duration` for an event type with several lengths.
   */
  async slots(eventTypeId: number, start: string, end: string, timeZone: string, duration?: number): Promise<Record<string, CalSlot[]>> {
    const q = new URLSearchParams({ eventTypeId: String(eventTypeId), start, end, timeZone, format: "range", ...(duration ? { duration: String(duration) } : {}) });
    const data = await this.call<Record<string, CalSlot[]>>("GET", `/slots?${q}`, VERSIONS.slots);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new AdapterError("upstream_unavailable", "Cal.com's slots were not in the documented form.");
    return data;
  }

  /** POST /v2/bookings. */
  createBooking = (b: Record<string, unknown>) => this.call<CalBooking>("POST", "/bookings", VERSIONS.booking, b);
  /** GET /v2/bookings/{uid}. */
  booking = (uid: string) => this.call<CalBooking>("GET", `/bookings/${encodeURIComponent(uid)}`, VERSIONS.booking);
  /** GET /v2/bookings with filters (`eventTypeId`, `attendeeEmail`, `afterStart`, `beforeEnd`): the first page of up to 100. */
  bookings = (filters: Record<string, string>) => this.call<CalBooking[]>("GET", `/bookings?${new URLSearchParams({ ...filters, limit: "100" })}`, VERSIONS.bookings);
  /** POST /v2/bookings/{uid}/cancel. */
  cancel = (uid: string, reason: string) => this.call<CalBooking>("POST", `/bookings/${encodeURIComponent(uid)}/cancel`, VERSIONS.booking, { cancellationReason: reason });
  /** POST /v2/bookings/{uid}/reschedule: answers the new booking, with a new uid. */
  reschedule = (uid: string, b: Record<string, unknown>) => this.call<CalBooking>("POST", `/bookings/${encodeURIComponent(uid)}/reschedule`, VERSIONS.booking, b);
}

// The fields this adapter reads, as documented.
export type CalMe = { id: number; username: string | null; email: string; name: string | null; timeZone: string; defaultScheduleId?: number | null };
export type CalConfirmationPolicy = { type?: "always" | "time"; noticeThreshold?: { unit?: "minutes" | "hours"; count?: number }; blockUnconfirmedBookingsInBooker?: boolean; disabled?: boolean };
export type CalBookingField = { field?: string; type?: string; slug?: string; required?: boolean; hidden?: boolean };
export type CalEventType = {
  id: number;
  lengthInMinutes: number;
  lengthInMinutesOptions?: number[];
  title?: string;
  slug?: string;
  description?: string | null;
  minimumBookingNotice?: number;
  price?: number;
  currency?: string;
  recurrence?: unknown;
  seats?: { seatsPerTimeSlot?: number; disabled?: boolean } | null;
  seatsPerTimeSlot?: number | null;
  confirmationPolicy?: CalConfirmationPolicy | null;
  requiresBookerEmailVerification?: boolean;
  bookingRequiresAuthentication?: boolean;
  disableCancelling?: { disabled?: boolean } | null;
  disableRescheduling?: { disabled?: boolean } | null;
  hidden?: boolean;
  bookingUrl?: string;
  bookingFields?: CalBookingField[];
};
export type CalSchedule = { id: number; timeZone: string; availability: { days: string[]; startTime: string; endTime: string }[]; overrides?: unknown[] };
export type CalSlot = { start: string; end?: string };
export type CalBooking = {
  id: number;
  uid: string;
  status: "accepted" | "pending" | "cancelled" | "rejected" | "awaiting_host";
  start: string;
  end: string;
  duration?: number;
  eventTypeId?: number;
  eventType?: { id?: number; slug?: string };
  metadata?: Record<string, string>;
  rescheduledToUid?: string;
  rescheduledFromUid?: string;
  attendees?: { name?: string; email?: string; timeZone?: string; absent?: boolean }[];
  updatedAt?: string | null;
};
