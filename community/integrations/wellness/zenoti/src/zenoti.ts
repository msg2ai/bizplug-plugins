/**
 * Zenoti API v1 client (https://docs.zenoti.com/, index https://docs.zenoti.com/llms.txt), one per connection.
 *
 * Access is the business's own API key, made at organization level in Zenoti (Configuration > Integrations > Apps:
 * a backend app, then "Generate API Key"), sent as `Authorization: apikey <key>` ("Authentication" guide). A key is
 * valid for one year and must then be renewed in Zenoti; a refused key ends the connection. The standard rate limit is
 * 60 calls a minute per organization ("Rate limits"), so this client is called sparingly and its answers are cached.
 *
 * Field names and shapes are the documented ones (the OpenAPI block and example of each reference page, December
 * 2026). Zenoti reports an error either with a 4xx status or with a non-null `error` (or `Error`) object in an
 * otherwise normal answer ("Response and error codes"); both are read as a refusal here.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** A refusal Zenoti gave (4xx other than 401, 403 and 429, or an `error` object) that the contract has no word for. */
export class ZenotiError extends Error {
  readonly status: number;
  /** Zenoti's numeric error code (502 "Slot is not available for reservation."), never its message. */
  readonly code: number | null;
  constructor(status: number, code: number | null) {
    super(`Zenoti answered ${status}${code === null ? "" : ` (code ${code})`}`);
    this.status = status;
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read; a day of open times is two calls. A booking is three calls and gets longer. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 8_000;
const RECONNECT = "Zenoti refused the saved API key; generate a new one in Zenoti (Configuration > Apps) and connect again.";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** The `error` (or `Error`) object of an answer, when it is set. */
function errorOf(body: unknown): { code: number | null } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const e = (body as { error?: unknown; Error?: unknown }).error ?? (body as { Error?: unknown }).Error;
  if (e === null || e === undefined || e === "") return null;
  const code = typeof e === "object" ? Number((e as { code?: unknown }).code) : NaN;
  return { code: Number.isFinite(code) ? code : null };
}

export class ZenotiClient {
  private readonly api: string;
  private readonly key: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, key: string, fetchImpl: FetchLike) {
    this.api = api;
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  /** One API call. Throws ZenotiError for a refusal the caller must judge, AdapterError for what the contract can say. */
  async call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          authorization: `apikey ${this.key}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Zenoti did not answer in time.");
    }
    const answer = await bodyOf(res);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new AdapterError("upstream_unavailable", "Zenoti's rate limit was reached; try again shortly.", Number.isFinite(after) && after > 0 ? after : 60);
    }
    if (res.status >= 500 || (res.status < 200 && res.status !== 0) || (res.status >= 300 && res.status < 400)) throw new AdapterError("upstream_unavailable", `Zenoti answered ${res.status}.`);
    const err = errorOf(answer);
    if (!res.ok) throw new ZenotiError(res.status, err?.code ?? null);
    if (err) {
      if (err.code === 401 || err.code === 438 || err.code === 602) throw new AdapterError("unauthorized", RECONNECT);
      throw new ZenotiError(res.status, err.code);
    }
    if (answer === null) throw new AdapterError("upstream_unavailable", "Zenoti's answer was not in the documented form.");
    return answer as T;
  }

  /** GET /v1/centers?expand=working_hours: the organization's centers, every page ("List all centers"). */
  async centers(): Promise<ZCenter[]> {
    const out: ZCenter[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await this.call<{ centers?: ZCenter[] }>("GET", `/v1/centers?${new URLSearchParams({ expand: "working_hours", Page: String(page), Size: "100" })}`);
      const list = Array.isArray(r.centers) ? r.centers.filter((c) => c && typeof c.id === "string") : null;
      if (!list) throw new AdapterError("upstream_unavailable", "Zenoti's centers were not in the documented form.");
      out.push(...list);
      if (list.length < 100) break;
    }
    return out;
  }

  /** GET /v1/Centers/{center_id}/services?expand=catalog_info: the center's active services, up to 300 ("List all services of a center"). */
  async services(centerId: string): Promise<ZService[]> {
    const out: ZService[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await this.call<{ services?: ZService[] }>("GET", `/v1/Centers/${encodeURIComponent(centerId)}/services?${new URLSearchParams({ expand: "catalog_info", page: String(page), size: "100" })}`);
      const list = Array.isArray(r.services) ? r.services.filter((s) => s && typeof s.id === "string") : null;
      if (!list) throw new AdapterError("upstream_unavailable", "Zenoti's services were not in the documented form.");
      out.push(...list);
      if (list.length < 100) break;
    }
    return out;
  }

  /** GET /v1/centers/{center_id}/therapists?date=: the therapists active in the center that day ("List all therapists of a center"). */
  async therapists(centerId: string, date: string): Promise<ZTherapist[]> {
    const r = await this.call<{ therapists?: ZTherapist[] }>("GET", `/v1/centers/${encodeURIComponent(centerId)}/therapists?${new URLSearchParams({ date })}`);
    if (!Array.isArray(r.therapists)) throw new AdapterError("upstream_unavailable", "Zenoti's therapists were not in the documented form.");
    return r.therapists.filter((t) => t && typeof t.id === "string");
  }

  /** POST /v1/bookings: a booking request (not yet an appointment) for one date; answers its `id` ("Create a service booking"). */
  async createBooking(b: ZBookingInput): Promise<string> {
    const r = await this.call<{ id?: unknown }>("POST", "/v1/bookings", b);
    if (typeof r.id !== "string" || !r.id) throw new AdapterError("upstream_unavailable", "Zenoti's answer to the booking had no booking id.");
    return r.id;
  }

  /** GET /v1/bookings/{booking_id}/slots: the slots of the booking's date, in the center's local time ("Retrieve available slots"). */
  async slots(bookingId: string): Promise<ZSlot[]> {
    const r = await this.call<{ slots?: ZSlot[] }>("GET", `/v1/bookings/${encodeURIComponent(bookingId)}/slots`);
    if (r.slots !== null && r.slots !== undefined && !Array.isArray(r.slots)) throw new AdapterError("upstream_unavailable", "Zenoti's slots were not in the documented form.");
    return (r.slots ?? []).filter((s) => s && typeof s.Time === "string");
  }

  /** POST /v1/bookings/{booking_id}/slots/reserve with `slot_time` (local): holds the time for a few minutes. */
  async reserve(bookingId: string, slotTime: string): Promise<ZReserved> {
    const r = await this.call<ZReserved | ZReserved[]>("POST", `/v1/bookings/${encodeURIComponent(bookingId)}/slots/reserve`, { slot_time: slotTime });
    const one = Array.isArray(r) ? r[0] : r;
    if (!one || one.is_reserved !== true) throw new ZenotiError(200, 502);
    return one;
  }

  /** POST /v1/bookings/{booking_id}/slots/confirm with `notes`: the appointment, on an invoice. */
  async confirm(bookingId: string, notes?: string): Promise<ZConfirmed> {
    const r = await this.call<ZConfirmed>("POST", `/v1/bookings/${encodeURIComponent(bookingId)}/slots/confirm`, notes ? { notes } : {});
    if (r.is_confirmed !== true || !r.invoice || typeof r.invoice.invoice_id !== "string") throw new AdapterError("upstream_unavailable", "Zenoti's answer to the confirmation was not in the documented form.");
    return r;
  }

  /** GET /v1/appointments/{appointment_id}. */
  appointment = (id: string) => this.call<ZAppointment>("GET", `/v1/appointments/${encodeURIComponent(id)}`);

  /** GET /v1/appointments?center_id&start_date&end_date (at most seven days apart), cancelled ones included. */
  async appointments(centerId: string, startDate: string, endDate: string): Promise<ZAppointment[]> {
    const r = await this.call<ZAppointment[] | { appointments?: ZAppointment[] }>("GET", `/v1/appointments?${new URLSearchParams({ center_id: centerId, start_date: startDate, end_date: endDate, include_no_show_cancel: "true" })}`);
    const list = Array.isArray(r) ? r : r.appointments;
    if (!Array.isArray(list)) throw new AdapterError("upstream_unavailable", "Zenoti's appointments were not in the documented form.");
    return list;
  }

  /** PUT /v1/invoices/{invoice_id}/cancel?comments=: cancels every appointment on the invoice ("Cancel a service booking"). */
  async cancelInvoice(invoiceId: string, comments: string): Promise<{ success?: boolean; is_charge_applied?: boolean }> {
    const r = await this.call<{ success?: boolean; is_charge_applied?: boolean }>("PUT", `/v1/invoices/${encodeURIComponent(invoiceId)}/cancel?${new URLSearchParams({ comments })}`);
    if (r.success !== true) throw new ZenotiError(200, null);
    return r;
  }

  /** GET /v1/guests/search?center_id&email: guests with this email ("Search for a guest"). */
  async guestsByEmail(centerId: string, email: string): Promise<ZGuest[]> {
    const r = await this.call<{ guests?: ZGuest[] }>("GET", `/v1/guests/search?${new URLSearchParams({ center_id: centerId, email })}`);
    return Array.isArray(r.guests) ? r.guests.filter((g) => g && typeof g.id === "string") : [];
  }

  /** POST /v1/guests ("Create a guest"). */
  async createGuest(g: Record<string, unknown>): Promise<ZGuest> {
    const r = await this.call<ZGuest>("POST", "/v1/guests", g);
    if (!r || typeof r.id !== "string") throw new AdapterError("upstream_unavailable", "Zenoti's answer to the new guest had no id.");
    return r;
  }
}

// The fields this adapter reads, as documented.
export type ZWorkingHours = { day_of_week?: string; start_time?: string; end_time?: string; is_closed?: boolean };
export type ZCenter = {
  id: string;
  code?: string;
  name?: string;
  display_name?: string;
  country?: { code?: string } | null;
  location?: { time_zone?: { id?: number; name?: string; standard_name?: string } | null } | null;
  currency?: { id?: number; code?: string } | null;
  address_info?: { address_1?: string; address_2?: string; city?: string; zip_code?: string } | null;
  contact_info?: { phone_1?: string | null; email?: string | null } | null;
  working_hours?: ZWorkingHours[] | null;
  additional_info?: { can_book?: boolean; cancellation_fee_duration?: number | null } | null;
};
export type ZService = {
  id: string;
  code?: string;
  name?: string;
  description?: string | null;
  duration?: number;
  price_info?: { currency_id?: number; sale_price?: number; include_tax?: boolean } | null;
  catalog_info?: { show_in_catalog?: boolean; can_book?: boolean; show_price?: boolean; display_name?: string } | null;
  add_ons_info?: { is_add_on?: boolean } | null;
  variants_info?: { is_variant?: boolean; has_variant?: boolean } | null;
};
export type ZTherapist = {
  id: string;
  personal_info?: { first_name?: string; last_name?: string; display_name?: string; nick_name?: string } | null;
  job_info?: { name?: string } | null;
  catalog_info?: { is_catalog_enabled?: boolean; display_name?: string } | null;
};
export type ZBookingInput = {
  center_id: string;
  date: string;
  is_only_catalog_employees: boolean;
  guests: { id?: string; invoice_id?: string; items: { item: { id: string }; therapist?: { id: string; gender: string }; invoice_item_id?: string }[] }[];
};
export type ZSlot = { Time: string; Available?: boolean; SalePrice?: number | null; Warnings?: unknown };
export type ZReserved = { is_reserved?: boolean; reservation_id?: string; expiry_time?: string };
export type ZConfirmed = {
  is_confirmed?: boolean;
  invoice?: { invoice_id?: string; guest?: { Id?: string }; items?: { item?: { id?: string }; appointment_id?: string; invoice_item_id?: string; start_time?: string; end_time?: string }[] };
};
export type ZAppointment = {
  appointment_id?: string;
  id?: string;
  invoice_id?: string;
  service?: { id?: string; name?: string } | null;
  start_time_utc?: string;
  end_time_utc?: string;
  status?: number;
  guest?: { id?: string; email?: string } | null;
  therapist?: { id?: string } | null;
  actual_completed_time?: string | null;
  checkin_time?: string | null;
};
export type ZGuest = { id: string; personal_info?: { email?: string; first_name?: string; last_name?: string } | null };
