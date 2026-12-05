/**
 * Open Dental API client (https://www.opendental.com/site/apispecification.html), one per connection, in Remote mode:
 * https://api.opendental.com/api/v1, which reaches the practice's own database through its eConnector.
 *
 * Every request carries `Authorization: ODFHIR {DeveloperKey}/{CustomerKey}` (API Developer Setup) and
 * `Content-Type: application/json` (API Implementation: required on every request). The developer key is this
 * deployment's; the customer key is the practice's. Open Dental throttles per customer key: one request a second for a
 * developer with any permission beyond ApiReadAll, one per five seconds with ApiReadAll alone; a request queued past
 * the limit answers 429 with Retry-After. A 400 also covers "the eConnector is not running"; a 504 a request that took
 * over 60 seconds. Date-times are `yyyy-MM-dd HH:mm:ss` with no zone: the practice's own clock (README: To verify).
 * Booleans come as the strings "true" and "false".
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read: one Open Dental call per read, given most of it. */
const READ_TIMEOUT_MS = 6_000;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Open Dental refused the customer key; check that the API is enabled in Open Dental (Setup > Advanced Setup > API) and the key is still there, then connect again.";

/** A 4xx other than 401 and 429: Open Dental refused and did nothing. Its text is never repeated (it may name a patient). */
export class OdRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Open Dental answered ${status}`);
    this.status = status;
  }
}

const broken = (what: string) => new AdapterError("upstream_unavailable", `Open Dental's ${what} was not in the documented form.`);
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** Open Dental's booleans are the strings "true" and "false"; a real boolean is read too. */
export const yes = (v: unknown) => v === true || v === "true";
const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : typeof v === "string" && /^\d{1,12}$/.test(v) ? Number(v) : NaN);

// The fields this adapter reads, as the resource pages document them.
export type OdAppointmentType = { AppointmentTypeNum: number; AppointmentTypeName: string; IsHidden: boolean; Pattern: string };
export type OdProvider = { ProvNum: number; Abbr: string; FName: string; LName: string; PreferredName: string; IsHidden: boolean; IsNotPerson: boolean; ProvStatus: string };
/** One open period of GET /appointments/Slots, local date-times as sent. */
export type OdSlot = { DateTimeStart: string; DateTimeEnd: string; ProvNum: number; OpNum: number };
export type OdAppointment = { AptNum: number; PatNum: number; AptStatus: string; Pattern: string; Confirmed: number; Op: number; ProvNum: number; AptDateTime: string; AppointmentTypeNum: number; Note: string };
export type OdPatient = { PatNum: number; LName: string; FName: string; Email: string };
export type OdDefinition = { DefNum: number; ItemName: string; IsHidden: boolean };

/** `yyyy-MM-dd HH:mm:ss`. */
export const LOCAL = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

function appointmentOf(r: unknown): OdAppointment {
  if (!record(r)) throw broken("appointment");
  const a = { AptNum: num(r.AptNum), PatNum: num(r.PatNum), Confirmed: num(r.Confirmed ?? 0), Op: num(r.Op ?? 0), ProvNum: num(r.ProvNum ?? 0), AppointmentTypeNum: num(r.AppointmentTypeNum ?? 0) };
  if (Object.values(a).some(Number.isNaN) || typeof r.AptStatus !== "string" || typeof r.AptDateTime !== "string" || !LOCAL.test(r.AptDateTime)) throw broken("appointment");
  return { ...a, AptStatus: r.AptStatus, AptDateTime: r.AptDateTime, Pattern: typeof r.Pattern === "string" ? r.Pattern : "", Note: typeof r.Note === "string" ? r.Note : "" };
}

export class OpenDentalClient {
  private readonly api: string;
  private readonly auth: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, developerKey: string, customerKey: string, fetchImpl: FetchLike) {
    this.api = api;
    this.auth = `ODFHIR ${developerKey}/${customerKey}`;
    this.fetchImpl = fetchImpl;
  }

  /** One call: the answer as JSON; AdapterError for what the contract can say; OdRefused for a refusal the caller judges. */
  async call(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { authorization: this.auth, accept: "application/json", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the keys must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Open Dental did not answer in time.");
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new AdapterError("upstream_unavailable", "Open Dental's rate limit for this practice was reached; try again shortly.", Number.isFinite(after) && after > 0 ? Math.min(Math.ceil(after), 120) : 5);
    }
    if (res.status >= 400 && res.status < 500) {
      await res.text().catch(() => "");
      throw new OdRefused(res.status);
    }
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Open Dental answered ${res.status}.`);
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw broken("answer");
    }
  }

  /** GET /preferences?PrefName=..: one preference's ValueString, or null. Used for the practice's name (PracticeTitle). */
  async preference(name: string): Promise<string | null> {
    const r = await this.call("GET", `/preferences?${new URLSearchParams({ PrefName: name })}`);
    if (!Array.isArray(r)) throw broken("preferences");
    const p = r.find((x) => record(x) && x.PrefName === name);
    return p && typeof p.ValueString === "string" ? p.ValueString : null;
  }

  /** GET /appointmenttypes (22.4.10). */
  async appointmentTypes(): Promise<OdAppointmentType[]> {
    const r = await this.call("GET", "/appointmenttypes");
    if (!Array.isArray(r)) throw broken("appointment types");
    return r
      .filter((t) => record(t) && !Number.isNaN(num(t.AppointmentTypeNum)) && typeof t.AppointmentTypeName === "string")
      .map((t) => ({ AppointmentTypeNum: num(t.AppointmentTypeNum), AppointmentTypeName: t.AppointmentTypeName, IsHidden: yes(t.IsHidden), Pattern: typeof t.Pattern === "string" ? t.Pattern : "" }));
  }

  /** GET /providers (21.1). */
  async providers(): Promise<OdProvider[]> {
    const r = await this.call("GET", "/providers");
    if (!Array.isArray(r)) throw broken("providers");
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    return r
      .filter((p) => record(p) && !Number.isNaN(num(p.ProvNum)))
      .map((p) => ({ ProvNum: num(p.ProvNum), Abbr: s(p.Abbr), FName: s(p.FName), LName: s(p.LName), PreferredName: s(p.PreferredName), IsHidden: yes(p.IsHidden), IsNotPerson: yes(p.IsNotPerson), ProvStatus: s(p.ProvStatus) }));
  }

  /** GET /definitions?Category=2: the appointment confirmation statuses (Appointments POST: "Confirmed: DefNum with Category 2"). */
  async confirmationStatuses(): Promise<OdDefinition[]> {
    const r = await this.call("GET", "/definitions?Category=2");
    if (!Array.isArray(r)) throw broken("definitions");
    return r.filter((d) => record(d) && !Number.isNaN(num(d.DefNum)) && typeof d.ItemName === "string").map((d) => ({ DefNum: num(d.DefNum), ItemName: d.ItemName, IsHidden: yes(d.IsHidden) }));
  }

  /**
   * GET /appointments/Slots: open periods from local day `dateStart` to `dateEnd` (inclusive) at least `lengthMinutes`
   * long, for `ProvNum` (default: the practice's default provider).
   */
  async slots(q: { dateStart: string; dateEnd: string; lengthMinutes: number; ProvNum?: number }): Promise<OdSlot[]> {
    const p = new URLSearchParams({ dateStart: q.dateStart, dateEnd: q.dateEnd, lengthMinutes: String(q.lengthMinutes), ...(q.ProvNum ? { ProvNum: String(q.ProvNum) } : {}) });
    const r = await this.call("GET", `/appointments/Slots?${p}`);
    if (!Array.isArray(r)) throw broken("slots");
    return r
      .filter((s) => record(s) && typeof s.DateTimeStart === "string" && LOCAL.test(s.DateTimeStart) && typeof s.DateTimeEnd === "string" && LOCAL.test(s.DateTimeEnd) && !Number.isNaN(num(s.ProvNum)) && !Number.isNaN(num(s.OpNum)))
      .map((s) => ({ DateTimeStart: s.DateTimeStart as string, DateTimeEnd: s.DateTimeEnd as string, ProvNum: num(s.ProvNum), OpNum: num(s.OpNum) }));
  }

  /** GET /patients?LName=&FName=&Email= (Patient Select search; partial names, so the caller matches exactly). */
  async findPatients(LName: string, FName: string, Email: string): Promise<OdPatient[]> {
    const r = await this.call("GET", `/patients?${new URLSearchParams({ LName, FName, Email, hideInactive: "true" })}`);
    if (!Array.isArray(r)) throw broken("patients");
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    return r.filter((p) => record(p) && !Number.isNaN(num(p.PatNum))).map((p) => ({ PatNum: num(p.PatNum), LName: s(p.LName), FName: s(p.FName), Email: s(p.Email) }));
  }

  /** POST /patients: LName and FName required; answers the patient. */
  async createPatient(p: { LName: string; FName: string; Email: string; WirelessPhone?: string }): Promise<number> {
    const r = await this.call("POST", "/patients", p);
    const n = record(r) ? num(r.PatNum) : NaN;
    if (Number.isNaN(n)) throw broken("new patient");
    return n;
  }

  /** POST /appointments: PatNum, Op and AptDateTime required. */
  createAppointment = async (a: Record<string, unknown>) => appointmentOf(await this.call("POST", "/appointments", a));
  /** GET /appointments/{AptNum}. */
  appointment = async (n: number) => appointmentOf(await this.call("GET", `/appointments/${n}`));
  /** GET /appointments?PatNum=&date=: one patient's appointments on one local day. */
  async appointmentsOf(PatNum: number, date: string): Promise<OdAppointment[]> {
    const r = await this.call("GET", `/appointments?${new URLSearchParams({ PatNum: String(PatNum), date })}`);
    if (!Array.isArray(r)) throw broken("appointments");
    return r.map(appointmentOf);
  }
  /** PUT /appointments/{AptNum}: only the fields sent change. The caller reads the appointment again. */
  update = async (n: number, fields: Record<string, unknown>) => void (await this.call("PUT", `/appointments/${n}`, fields));
  /** PUT /appointments/{AptNum}/Break: only a Scheduled appointment can be broken. */
  breakAppointment = async (n: number) => void (await this.call("PUT", `/appointments/${n}/Break`, { sendToUnscheduledList: "false" }));
}
