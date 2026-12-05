/**
 * NexHealth Synchronizer API client (https://docs.nexhealth.com, API version v3.0.0, also named v20240412), one per
 * connection. Every field name and path here is the documented one (the OpenAPI block of each reference page,
 * December 2026); README: What is verified.
 *
 *   POST  /authenticates                      Authorization: <API key> (no "Bearer"); answers data.token, a bearer
 *                                             token that lasts one hour (sandbox and production alike)
 *   GET   /locations/{id}                     name, address, phone, tz, insert_appt_client, map_by_operatory, inactive
 *   GET   /appointment_types?subdomain&location_id     id, name, minutes, bookable_online
 *   GET   /providers?subdomain&location_id&requestable=true   id, name, display_name, availabilities[].appointment_types
 *   GET   /available_slots?subdomain&start_date&days&lids[]&appointment_type_id[&pids[]]
 *                                             data[] { lid, pid, operatory_id, slots[] { time, end_time, provider_id,
 *                                             operatory_id } }, times in the practice's time zone, with an offset
 *   GET   /patients?subdomain&location_id&email&phone_number&inactive=false&non_patient=false&location_strict=true
 *   POST  /appointments?subdomain&location_id&notify_patient=true   { appt: { patient_id, provider_id, operatory_id,
 *                                             start_time, end_time, appointment_type_id, note, referrer } }
 *   GET   /appointments?subdomain&location_id&start&end&patient_ids[]   (finding what a lost answer made)
 *   GET   /appointments/{id}?subdomain
 *   PATCH /appointments/{id}?subdomain        { appt: { cancelled: true } }
 *
 * Every call sends `Nex-Api-Version: v3.0.0` (without it, an endpoint may answer 404 or in the older v2 shape, and
 * slot and booking calls fall under a 10-a-second limit) and a `User-Agent` that names the adapter (NexHealth's
 * Cloudflare refuses default client names with 403). Every answer is `{ code, description, error, data, count }`.
 */
import { createHash } from "node:crypto";
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

export const VERSION = "v3.0.0";
export const USER_AGENT = "BizPlug-NexHealth-Adapter/0.1";

/** BizPlug waits 8 seconds for a read call: the token and one call fit. A booking is given longer. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
/** A bearer token lasts an hour; one is used for at most 50 minutes. */
const TOKEN_MS = 50 * 60_000;
const MAX_TOKENS = 2_000;
const RECONNECT = "NexHealth refused the saved API key; connect again with a working key.";

/** NexHealth answered and refused (a 4xx other than 401 and 429): nothing was done. The caller decides what it means. */
export class Refused extends Error {
  readonly status: number;
  /** NexHealth's own message (`error[0]`), cut short. It names the problem, never the patient. */
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`NexHealth answered ${status}`);
    this.status = status;
    this.reason = reason;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `NexHealth's ${what} was not in the documented form.`);
const int = (v: unknown): number | undefined => (Number.isInteger(v) ? (v as number) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export type NexLocation = {
  id: number;
  name: string;
  tz: string;
  street_address?: string;
  street_address_2?: string;
  city?: string;
  state?: string;
  zip_code?: string;
  country_code?: string;
  phone_number?: string;
  insert_appt_client: boolean;
  map_by_operatory: boolean;
  inactive: boolean;
};
export type NexType = { id: number; name: string; minutes: number; bookable_online: boolean };
export type NexProvider = { id: number; name: string; typeIds: number[] };
/** One open time: its instant (ms) and end, and who and where it would be booked with. */
export type NexSlot = { start: number; end: number; provider_id: number; operatory_id?: number };
export type NexPatient = { id: number; name: string; first_name?: string; last_name?: string; email?: string };
export type NexAppointment = {
  id: number;
  patient_id?: number;
  provider_id?: number;
  start: number;
  end: number;
  confirmed: boolean;
  cancelled: boolean;
  patient_missed: boolean;
  checked_out: boolean;
  appointment_type_id?: number;
  referrer?: string;
};

/** Bearer tokens, by a hash of the API key: one /authenticates an hour per key and process. Never written to the store. */
const tokens = new Map<string, { token: string; until: number }>();
/** A sign-in under way, by the same name: calls made together share one. */
const signing = new Map<string, Promise<string>>();
const keyName = (key: string) => createHash("sha256").update(key).digest("base64url");

export class NexClient {
  private readonly api: string;
  private readonly key: string;
  private readonly subdomain: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(deps: { api: string; fetch: FetchLike; now: () => number }, key: string, subdomain: string) {
    this.api = deps.api;
    this.fetchImpl = deps.fetch;
    this.now = deps.now;
    this.key = key;
    this.subdomain = subdomain;
  }

  private async send(method: string, path: string, authorization: string, body?: unknown): Promise<{ status: number; answer: unknown; retryAfter?: number }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          authorization,
          accept: "application/json",
          "nex-api-version": VERSION,
          "user-agent": USER_AGENT,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the API key and the patient's details must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "NexHealth did not answer in time.");
    }
    const text = await res.text();
    let answer: unknown = null;
    try {
      answer = text ? JSON.parse(text) : null;
    } catch {
      answer = null;
    }
    const ra = Number(res.headers.get("retry-after"));
    return { status: res.status, answer, ...(Number.isFinite(ra) && ra > 0 ? { retryAfter: Math.min(ra, 300) } : {}) };
  }

  /** A bearer token for this key: the one this process holds, or a new one from POST /authenticates. */
  private async token(fresh = false): Promise<string> {
    const name = keyName(this.key);
    const held = tokens.get(name);
    if (!fresh && held && held.until > this.now()) return held.token;
    const pending = signing.get(name);
    if (pending) return pending;
    const p = this.signIn(name).finally(() => signing.delete(name));
    signing.set(name, p);
    return p;
  }

  private async signIn(name: string): Promise<string> {
    const r = await this.send("POST", "/authenticates", this.key);
    if (r.status === 401 || r.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (r.status === 429) throw new AdapterError("upstream_unavailable", "NexHealth's rate limit was reached; try again shortly.", r.retryAfter ?? 30);
    const token = (r.answer as { data?: { token?: unknown } } | null)?.data?.token;
    if (r.status !== 200 && r.status !== 201) throw new AdapterError("upstream_unavailable", `NexHealth answered ${r.status} to the sign-in.`);
    if (typeof token !== "string" || !token || /[^\x21-\x7e]/.test(token)) throw broken("bearer token");
    tokens.delete(name);
    if (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value!);
    tokens.set(name, { token, until: this.now() + TOKEN_MS });
    return token;
  }

  /**
   * One call with the bearer token; a token NexHealth no longer takes (it says 401, or 403 "no access", which is also
   * what an expired token gets) is renewed once. Answers `data`; throws Refused for a 4xx the caller must judge.
   */
  async call<T>(method: "GET" | "POST" | "PATCH", path: string, query: [string, string][], body?: unknown): Promise<T> {
    const q = new URLSearchParams([["subdomain", this.subdomain], ...query]);
    const target = `${path}?${q}`;
    let r = await this.send(method, target, `Bearer ${await this.token()}`, body);
    if (r.status === 401 || r.status === 403) r = await this.send(method, target, `Bearer ${await this.token(true)}`, body);
    if (r.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (r.status === 429) throw new AdapterError("upstream_unavailable", "NexHealth's rate limit was reached; try again shortly.", r.retryAfter ?? 30);
    if (r.status >= 500 || r.status < 200 || (r.status >= 300 && r.status < 400)) throw new AdapterError("upstream_unavailable", `NexHealth answered ${r.status}.`);
    const a = r.answer as { code?: unknown; data?: unknown; error?: unknown } | null;
    if (r.status >= 400) {
      const reason = Array.isArray(a?.error) && typeof a.error[0] === "string" ? a.error[0].slice(0, 160) : "";
      throw new Refused(r.status, reason);
    }
    if (!record(a) || a.code !== true || a.data === undefined) throw broken("answer");
    return a.data as T;
  }

  /** GET /locations/{id}. */
  async location(id: number): Promise<NexLocation> {
    const d = await this.call<Record<string, unknown>>("GET", `/locations/${id}`, []);
    if (!record(d) || int(d.id) !== id || typeof d.name !== "string" || typeof d.tz !== "string") throw broken("location");
    const opt = (k: string) => (typeof d[k] === "string" && d[k] ? { [k]: d[k] as string } : {});
    return {
      id,
      name: d.name,
      tz: d.tz,
      ...opt("street_address"),
      ...opt("street_address_2"),
      ...opt("city"),
      ...opt("state"),
      ...opt("zip_code"),
      ...opt("country_code"),
      ...opt("phone_number"),
      insert_appt_client: d.insert_appt_client === true,
      map_by_operatory: d.map_by_operatory === true,
      inactive: d.inactive === true,
    };
  }

  /** GET /appointment_types for the location. A type without an id, a name or a length is left out. */
  async appointmentTypes(locationId: number): Promise<NexType[]> {
    const d = await this.call<unknown[]>("GET", "/appointment_types", [["location_id", String(locationId)]]);
    if (!Array.isArray(d)) throw broken("appointment types");
    return d
      .filter((t): t is Record<string, unknown> => record(t) && int(t.id) !== undefined && typeof t.name === "string" && int(t.minutes) !== undefined)
      .map((t) => ({ id: t.id as number, name: t.name as string, minutes: t.minutes as number, bookable_online: t.bookable_online === true }));
  }

  /** GET /providers bookable online at the location, with the appointment types their working hours there take. */
  async providers(locationId: number): Promise<NexProvider[]> {
    const d = await this.call<unknown[]>("GET", "/providers", [["location_id", String(locationId)], ["requestable", "true"], ["inactive", "false"], ["per_page", "300"]]);
    if (!Array.isArray(d)) throw broken("providers");
    return d
      .filter((p): p is Record<string, unknown> => record(p) && int(p.id) !== undefined && p.inactive !== true)
      .map((p) => {
        const hours = Array.isArray(p.availabilities) ? p.availabilities.filter((a) => record(a) && a.active !== false && (a.location_id === undefined || a.location_id === locationId)) : [];
        const typeIds = [...new Set(hours.flatMap((a) => (Array.isArray(a.appointment_types) ? a.appointment_types.map((t: unknown) => (record(t) ? int(t.id) : undefined)) : [])).filter((x): x is number => x !== undefined))];
        const name = str(p.display_name) || str(p.name) || [str(p.first_name), str(p.last_name)].filter(Boolean).join(" ") || `Provider ${p.id}`;
        return { id: p.id as number, name, typeIds };
      });
  }

  /**
   * GET /available_slots: the open times of one appointment type at the location for `days` days from `startDate` (the
   * practice's local dates), with one provider or every one. One operatory per time (the default).
   */
  async slots(locationId: number, typeId: number, startDate: string, days: number, providerId?: number): Promise<NexSlot[]> {
    const query: [string, string][] = [["start_date", startDate], ["days", String(days)], ["lids[]", String(locationId)], ["appointment_type_id", String(typeId)], ...(providerId ? ([["pids[]", String(providerId)]] as [string, string][]) : [])];
    const d = await this.call<unknown[]>("GET", "/available_slots", query);
    if (!Array.isArray(d)) throw broken("available slots");
    const out: NexSlot[] = [];
    for (const g of d) {
      if (!record(g) || !Array.isArray(g.slots)) continue;
      if (g.lid !== undefined && int(g.lid) !== locationId) continue;
      for (const s of g.slots) {
        if (!record(s)) continue;
        const start = Date.parse(String(s.time));
        const end = Date.parse(String(s.end_time));
        const provider = int(s.provider_id) ?? int(g.pid);
        const operatory = int(s.operatory_id) ?? int(g.operatory_id);
        if (Number.isNaN(start) || provider === undefined) continue;
        out.push({ start, end: Number.isNaN(end) || end <= start ? Number.NaN : end, provider_id: provider, ...(operatory !== undefined && operatory > 0 ? { operatory_id: operatory } : {}) });
      }
    }
    return out.sort((a, b) => a.start - b.start || a.provider_id - b.provider_id);
  }

  /** GET /patients matching an email or a phone number at this location (both widen the search), bookable ones only. */
  async patients(locationId: number, email: string, phone?: string): Promise<NexPatient[]> {
    const query: [string, string][] = [["location_id", String(locationId)], ["email", email], ...(phone ? ([["phone_number", phone]] as [string, string][]) : []), ["inactive", "false"], ["non_patient", "false"], ["location_strict", "true"], ["per_page", "50"]];
    const d = await this.call<unknown>("GET", "/patients", query);
    // The reference gives `data` as the list; older examples wrap it as `data.patients`. Both are read.
    const list = Array.isArray(d) ? d : record(d) && Array.isArray(d.patients) ? d.patients : null;
    if (!list) throw broken("patients");
    return list
      .filter((p): p is Record<string, unknown> => record(p) && int(p.id) !== undefined)
      .map((p) => ({ id: p.id as number, name: str(p.name) ?? "", ...(str(p.first_name) ? { first_name: str(p.first_name) } : {}), ...(str(p.last_name) ? { last_name: str(p.last_name) } : {}), ...(str(p.email) ? { email: str(p.email) } : {}) }));
  }

  /** POST /appointments. */
  async create(locationId: number, appt: Record<string, unknown>): Promise<NexAppointment> {
    const d = await this.call<Record<string, unknown>>("POST", "/appointments", [["location_id", String(locationId)], ["notify_patient", "true"]], { appt });
    return appointmentOf(record(d) && record(d.appt) ? d.appt : null);
  }

  /** GET /appointments in a window for one patient: what an earlier attempt may have made. */
  async appointmentsOf(locationId: number, patientId: number, start: number, end: number): Promise<NexAppointment[]> {
    const d = await this.call<unknown>("GET", "/appointments", [["location_id", String(locationId)], ["start", new Date(start).toISOString()], ["end", new Date(end).toISOString()], ["patient_ids[]", String(patientId)], ["per_page", "50"]]);
    const list = Array.isArray(d) ? d : record(d) && Array.isArray(d.appointments) ? d.appointments : null;
    if (!list) throw broken("appointments");
    const out: NexAppointment[] = [];
    for (const a of list) {
      try {
        out.push(appointmentOf(a));
      } catch {
        // one the documentation would not recognise is not one this adapter made
      }
    }
    return out;
  }

  /** GET /appointments/{id}. */
  appointment = async (id: number) => appointmentOf(await this.call("GET", `/appointments/${id}`, []));

  /** PATCH /appointments/{id} with `cancelled: true`; subdomain in the query, never in the body. */
  cancel = async (id: number) => appointmentOf(((await this.call<Record<string, unknown>>("PATCH", `/appointments/${id}`, [], { appt: { cancelled: true } })) as { appt?: unknown })?.appt);
}

/** An appointment as documented: an id, real times, its flags. */
function appointmentOf(a: unknown): NexAppointment {
  if (!record(a) || int(a.id) === undefined) throw broken("appointment");
  const start = Date.parse(String(a.start_time));
  const end = Date.parse(String(a.end_time));
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) throw broken("appointment");
  return {
    id: a.id as number,
    ...(int(a.patient_id) !== undefined ? { patient_id: a.patient_id as number } : {}),
    ...(int(a.provider_id) !== undefined ? { provider_id: a.provider_id as number } : {}),
    start,
    end,
    confirmed: a.confirmed === true,
    cancelled: a.cancelled === true,
    patient_missed: a.patient_missed === true,
    checked_out: a.checked_out === true,
    ...(int(a.appointment_type_id) ? { appointment_type_id: a.appointment_type_id as number } : {}),
    ...(typeof a.referrer === "string" ? { referrer: a.referrer } : {}),
  };
}

/** For the tests: forget the bearer tokens this process holds. */
export const forgetTokens = () => {
  tokens.clear();
  signing.clear();
};
