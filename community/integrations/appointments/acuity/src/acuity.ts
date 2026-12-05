/**
 * Acuity Scheduling API v1 client (https://developers.acuityscheduling.com/reference), one per connection.
 *
 * Access is the business's own numeric user id and API key (Acuity: Integrations > API), sent as HTTP Basic auth over
 * https: the user id is the user name, the key the password (Quick Start). Nothing renews them, so a refused pair ends
 * the connection. Calls are made as a client, never with `admin=true`: Acuity then applies the business's own
 * availability, notice and cancellation rules, as on its scheduling page. Field names and types are the documented
 * ones (each reference page, December 2026). Rate limits are not documented.
 */
import { AdapterError, localParts, type FetchLike } from "../../../kit/src/index.ts";

/** An answer Acuity refused (a 4xx other than 401, 403 and 429): it did nothing. `code` is Acuity's own `error` code. */
export class AcuityError extends Error {
  readonly status: number;
  /** Acuity's `error` code (`not_available`, `required_field`), never its message: that may repeat what a customer typed. */
  readonly code: string;
  constructor(status: number, code: string) {
    super(`Acuity Scheduling answered ${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read call: two of these fit. A booking is given longer. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Acuity Scheduling refused the saved user id and API key; connect the account again.";

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Acuity Scheduling's ${what} was not in the documented form.`);

/**
 * "2016-02-04T13:00:00-0800", as Acuity writes a time (availability/times, an appointment's `datetime`), as an instant.
 * Read here rather than by Date.parse, which does not promise to read an offset without a colon.
 */
export function acuityTime(v: unknown): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(String(v ?? ""));
  if (!m) return Number.NaN;
  const off = m[5] === "Z" ? "Z" : `${m[5].slice(0, 3)}:${m[5].slice(-2)}`;
  return Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4] ?? "00"}${off}`);
}

/** An instant as Acuity writes one, in `timeZone`: "2027-03-29T09:00:00+0200". */
export function acuityFormat(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const local = `${p.date}T${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}:${String(p.seconds).padStart(2, "0")}`;
  const off = Math.round((Date.parse(`${local}Z`) - ms) / 60_000);
  return `${local}${off < 0 ? "-" : "+"}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}${String(Math.abs(off) % 60).padStart(2, "0")}`;
}

export class AcuityClient {
  private readonly api: string;
  private readonly auth: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, userId: string, key: string, fetchImpl: FetchLike) {
    this.api = api;
    this.auth = `Basic ${Buffer.from(`${userId}:${key}`).toString("base64")}`;
    this.fetchImpl = fetchImpl;
  }

  /** One API call. Throws AcuityError for a refusal the caller must judge, AdapterError for anything the contract can say. */
  async call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { authorization: this.auth, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Acuity Scheduling did not answer in time.");
    }
    const text = await res.text();
    let answer: unknown = null;
    try {
      answer = text ? JSON.parse(text) : null;
    } catch {
      answer = null;
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Acuity Scheduling's rate limit was reached; try again shortly.", 30);
    if (res.status >= 400 && res.status < 500) {
      const code = record(answer) && typeof answer.error === "string" ? answer.error.slice(0, 60) : "unknown";
      throw new AcuityError(res.status, code);
    }
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Acuity Scheduling answered ${res.status}.`);
    if (answer === null) throw new AdapterError("upstream_unavailable", "Acuity Scheduling's answer was not JSON.");
    return answer as T;
  }

  /** GET /me: the account, its time zone, currency and scheduling page. */
  async me(): Promise<AcuityMe> {
    const r = await this.call<AcuityMe>("GET", "/me");
    if (!record(r) || typeof r.id !== "number" || typeof r.timezone !== "string") throw broken("account");
    return r;
  }

  /** GET /appointment-types: every type that is not deleted. */
  async appointmentTypes(): Promise<AcuityType[]> {
    const r = await this.call<AcuityType[]>("GET", "/appointment-types");
    if (!Array.isArray(r)) throw broken("appointment types");
    return r.filter((t) => record(t) && Number.isInteger(t.id) && typeof t.name === "string" && Number.isInteger(t.duration));
  }

  /** GET /calendars: the people or rooms the account schedules. */
  async calendars(): Promise<AcuityCalendar[]> {
    const r = await this.call<AcuityCalendar[]>("GET", "/calendars");
    if (!Array.isArray(r)) throw broken("calendars");
    return r.filter((c) => record(c) && Number.isInteger(c.id) && typeof c.name === "string");
  }

  /** GET /forms: the intake forms and their fields. */
  async forms(): Promise<AcuityForm[]> {
    const r = await this.call<AcuityForm[]>("GET", "/forms");
    if (!Array.isArray(r)) throw broken("forms");
    return r.filter(record) as AcuityForm[];
  }

  /** GET /availability/dates: the dates of `month` (YYYY-MM) with at least one open time. */
  async dates(appointmentTypeID: number, month: string, timezone: string, calendarID?: number): Promise<string[]> {
    const q = new URLSearchParams({ month, appointmentTypeID: String(appointmentTypeID), timezone, ...(calendarID ? { calendarID: String(calendarID) } : {}) });
    const r = await this.call<{ date?: unknown }[]>("GET", `/availability/dates?${q}`);
    if (!Array.isArray(r)) throw broken("open dates");
    return r.map((d) => String(d?.date ?? "")).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  }

  /** GET /availability/times: the open start times of one date, as instants. */
  async times(appointmentTypeID: number, date: string, timezone: string, calendarID?: number): Promise<number[]> {
    const q = new URLSearchParams({ date, appointmentTypeID: String(appointmentTypeID), timezone, ...(calendarID ? { calendarID: String(calendarID) } : {}) });
    const r = await this.call<{ time?: unknown }[]>("GET", `/availability/times?${q}`);
    if (!Array.isArray(r)) throw broken("open times");
    return r.map((t) => acuityTime(t?.time)).filter((t) => !Number.isNaN(t));
  }

  /** POST /appointments, as a client: Acuity checks the time is open and the form complete. */
  createAppointment = (b: Record<string, unknown>) => this.call<AcuityAppointment>("POST", "/appointments", b).then(appointmentOf);
  /** GET /appointments/{id}. */
  appointment = (id: string) => this.call<AcuityAppointment>("GET", `/appointments/${encodeURIComponent(id)}`).then(appointmentOf);
  /** GET /appointments with filters (`email`, `appointmentTypeID`, `minDate`, `maxDate`): scheduled ones only. */
  async appointments(filters: Record<string, string>): Promise<AcuityAppointment[]> {
    const r = await this.call<unknown[]>("GET", `/appointments?${new URLSearchParams({ max: "100", ...filters })}`);
    if (!Array.isArray(r)) throw broken("appointments");
    return r.flatMap((a) => {
      try {
        return [appointmentOf(a)];
      } catch {
        return [];
      }
    });
  }
  /** PUT /appointments/{id}/cancel, as a client: Acuity's cancellation rules apply. */
  cancel = (id: string, cancelNote: string) => this.call<AcuityAppointment>("PUT", `/appointments/${encodeURIComponent(id)}/cancel`, { cancelNote }).then(appointmentOf);
  /** PUT /appointments/{id}/reschedule, as a client: the same appointment (same id) at another time. */
  reschedule = (id: string, b: Record<string, unknown>) => this.call<AcuityAppointment>("PUT", `/appointments/${encodeURIComponent(id)}/reschedule`, b).then(appointmentOf);
}

/** An appointment as documented: a numeric id, a time Acuity wrote with its offset, a length in minutes. */
function appointmentOf(r: unknown): AcuityAppointment {
  if (!record(r) || !Number.isInteger(r.id) || Number.isNaN(acuityTime(r.datetime))) throw broken("appointment");
  return r as unknown as AcuityAppointment;
}

// The fields this adapter reads, as documented.
export type AcuityMe = { id: number; email?: string; timezone: string; currency?: string; schedulingPage?: string; name?: string; plan?: string };
export type AcuityType = {
  id: number;
  name: string;
  /** Documented as a string ("true"); read either way. */
  active?: string | boolean;
  description?: string;
  duration: number;
  /** In the account's currency, as a decimal string: "200.00". */
  price?: string;
  category?: string;
  private?: boolean;
  type?: "service" | "class" | "series";
  classSize?: number | null;
  calendarIDs?: number[];
};
export type AcuityCalendar = { id: number; name: string; email?: string; description?: string; location?: string; timezone?: string };
export type AcuityFormField = { id: number; name?: string; required?: boolean; type?: string; options?: string[] };
export type AcuityForm = { id: number; name?: string; hidden?: boolean; appointmentTypeIDs?: number[]; fields?: AcuityFormField[] };
export type AcuityAppointment = {
  id: number;
  firstName?: string;
  lastName?: string;
  email?: string;
  datetime: string;
  duration?: string;
  appointmentTypeID?: number;
  calendarID?: number;
  timezone?: string;
  canClientCancel?: boolean;
  canClientReschedule?: boolean;
  /** Present on a cancelled appointment: true when the business marked a no-show. */
  noShow?: boolean;
  /** Not in the reference pages' examples; read when present (README: to verify). */
  canceled?: boolean;
};
