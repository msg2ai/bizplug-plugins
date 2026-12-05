/**
 * A stand-in for Dentally's NexGen API (version 2026-01-01), answering with the shapes of its OpenAPI description
 * (https://docs.api.dentally.com, nexgen.json): the client-credentials token endpoint, practice, sites, practitioners,
 * appointment reasons and cancellation reasons, practitioners' availabilities, patient search, and appointments
 * (create, get, list, update, cancel). It computes each practitioner's free time from a weekly rota and the
 * appointments it holds; it is not Dentally. It is stricter than Dentally in one way: a call without
 * `Dentally-API-Version: 2026-01-01` is refused (400), where Dentally would answer its default version. Nothing here
 * reaches the network.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { addDays, createCaller, localParts, MemoryKv, zonedToUtc, type Env, type Kv } from "../../../kit/src/index.ts";
import { API_VERSION } from "../src/dentally.ts";
import { createDentally } from "../src/app.ts";

/** Thursday 2027-03-25, 10:00 in London (GMT): the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const API = "https://api.dentally.co/v2";
export const BASE = "https://adapters.example";
export const ZONE = "Europe/London";
export const PRACTICE = "5d0a8c1e-2f3b-4c5d-8e9f-0a1b2c3d4e5f";
/** Not real credentials: the stand-in's. */
export const CLIENT = { id: "standin-client-0001", secret: "standin-secret-0000000000000000" };
export const PARTNER = { id: "standin-partner-0001", secret: "standin-partner-secret-00000000" };

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const SITE = { leeds: id(1), york: id(2) };
export const DR = { patel: id(11), lee: id(12), retired: id(13), york: id(14) };
export const REASON = { exam: id(21), hygiene: id(22), emergency: id(23), old: id(24) };
export const CANCEL = { patient: id(31), practice: id(32), dna: id(33) };
export const PATIENT = { ana: id(41), john: id(42), jane: id(43), anaAu: id(44), blocked: id(45), conform: id(46) };

export type Call = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const stamp = "2026-01-05T09:00:00Z";
const address = (line1: string, locality: string, postal: string) => ({ address_line_1: line1, address_line_2: null, address_line_3: null, locality, administrative_area: "West Yorkshire", postal_code: postal });
const week = (open: string | null, close: string | null, sat: [string, string] | null) =>
  ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((weekday) => ({ weekday, ...(weekday === "Sunday" ? { open_at: null, close_at: null } : weekday === "Saturday" ? { open_at: sat?.[0] ?? null, close_at: sat?.[1] ?? null } : { open_at: open, close_at: close }) }));
const patient = (pid: string, first: string, last: string, email: string | null, extra: Record<string, unknown> = {}) => ({
  id: pid, created_at: stamp, updated_at: stamp, acquisition_source_id: null, is_active: true, address: address("1 Main Street", "Leeds", "LS1 1AA"), date_of_birth: "1990-01-01",
  dentist_id: DR.patel, email_address: email, ethnicity: "99", first_name: first, middle_name: null, last_name: last, family_id: null, biological_sex: "female", phones: [], hygienist_id: null,
  payment_plan_id: id(90), fee_schedule_id: id(90), preferred_name: null, preferred_phone_type: "mobile", is_appointment_booking_prevented: false, site_id: SITE.leeds, title: "Ms", health_provider: [], custom_fields: [], ...extra,
});

export function fixtures() {
  return {
    practice: { id: PRACTICE, name: "Leeds Smile Dental", address: address("12 Park Row", "Leeds", "LS1 5HD"), contact_details: { email_address: "desk@smile.example", phone_number: "0113 496 0000", website_url: "https://smile.example" }, time_zone: ZONE, country_code: "GB", currency_code: "GBP", created_at: stamp, updated_at: stamp },
    sites: [
      { id: SITE.leeds, name: "Leeds Road", address: address("12 Park Row", "Leeds", "LS1 5HD"), contact_details: { email_address: null, phone_number: "0113 496 0001", website_url: null }, opening_hours: week("08:30", "17:30", ["09:00", "12:00"]), created_at: stamp, updated_at: stamp },
      { id: SITE.york, name: "York", address: address("3 Stonegate", "York", "YO1 8AS"), contact_details: { email_address: null, phone_number: null, website_url: null }, opening_hours: week("09:00", "17:00", null), created_at: stamp, updated_at: stamp },
    ],
    practitioners: [
      { id: DR.patel, name: "Dr Priya Patel", user_id: id(51), site_id: SITE.leeds, role: null, nhs_number: null, gdc_number: "123456", active: true, created_at: stamp, updated_at: stamp },
      { id: DR.lee, name: "Sam Lee", user_id: id(52), site_id: SITE.leeds, role: "Hygienist", nhs_number: null, gdc_number: "234567", active: true, created_at: stamp, updated_at: stamp },
      { id: DR.retired, name: "Dr Old", user_id: id(53), site_id: SITE.leeds, role: null, nhs_number: null, gdc_number: null, active: false, created_at: stamp, updated_at: stamp },
      { id: DR.york, name: "Dr York", user_id: id(54), site_id: SITE.york, role: null, nhs_number: null, gdc_number: null, active: true, created_at: stamp, updated_at: stamp },
    ],
    /** Local working windows by weekday (mon..sun) per practitioner. */
    rota: {
      [DR.patel]: { mon: [["09:00", "12:30"], ["13:30", "17:00"]], tue: [["09:00", "12:30"], ["13:30", "17:00"]], wed: [["09:00", "12:30"], ["13:30", "17:00"]], thu: [["09:00", "12:30"], ["13:30", "17:00"]], fri: [["09:00", "12:30"], ["13:30", "17:00"]], sat: [["09:00", "11:00"]], sun: [["10:00", "11:00"]] },
      [DR.lee]: { mon: [["09:00", "12:00"]], wed: [["14:00", "17:00"]] },
      [DR.york]: { mon: [["09:00", "17:00"]] },
    } as Record<string, Record<string, [string, string][]>>,
    reasons: [
      { id: REASON.exam, name: "Examination", is_active: true, created_at: stamp, updated_at: stamp },
      { id: REASON.hygiene, name: "Scale and polish", is_active: true, created_at: stamp, updated_at: stamp },
      { id: REASON.emergency, name: "Emergency", is_active: true, created_at: stamp, updated_at: stamp },
      { id: REASON.old, name: "Old check", is_active: false, created_at: stamp, updated_at: stamp },
    ],
    cancellationReasons: [
      { id: CANCEL.practice, name: "Practice cancelled", type: "cancelled", is_active: true, created_at: stamp, updated_at: stamp },
      { id: CANCEL.patient, name: "Patient cancelled", type: "cancelled", is_active: true, created_at: stamp, updated_at: stamp },
      { id: CANCEL.dna, name: "Did not attend", type: "did_not_attend", is_active: true, created_at: stamp, updated_at: stamp },
    ],
    patients: [
      patient(PATIENT.ana, "Ana", "Silva", "ana@example.com"),
      patient(PATIENT.anaAu, "Ana", "Silva", "ana@example.com.au"),
      patient(PATIENT.john, "John", "Smith", "smith@example.com", { family_id: id(60), biological_sex: "male", title: "Mr" }),
      patient(PATIENT.jane, "Jane", "Smith", "smith@example.com", { family_id: id(60) }),
      patient(PATIENT.blocked, "Bo", "Blocked", "blocked@example.com", { is_appointment_booking_prevented: true }),
      patient(PATIENT.conform, "BizPlug", "Conformance", "conform-test@example.com"),
    ],
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeDentally(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, appointments: [] as any[], clients: new Map([[CLIENT.id, CLIENT.secret], [PARTNER.id, PARTNER.secret]]), tokens: new Map<string, string>(), granted: new Set([`${CLIENT.id} ${PRACTICE}`, `${PARTNER.id} ${PRACTICE}`]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" } });
  const problem = (status: number, title: string, detail: string, path = "") => answer(status, { type: "about:blank", title, status, detail, instance: path, traceId: randomBytes(8).toString("hex") });
  /** A list page: `limit` (default 20, at most 100) and an opaque cursor. */
  const page = (rows: unknown[], q: URLSearchParams) => {
    const limit = Math.min(100, Number(q.get("limit") ?? 20));
    const from = q.get("cursor") ? Number(Buffer.from(q.get("cursor")!, "base64url").toString()) : 0;
    const next = from + limit < rows.length ? Buffer.from(String(from + limit)).toString("base64url") : null;
    return answer(200, { data: rows.slice(from, from + limit), meta: { cursor: next } });
  };
  const live = (a: any) => a.state !== "Cancelled"; // eslint-disable-line @typescript-eslint/no-explicit-any

  /** A practitioner's free intervals between two instants: rota windows, less live appointments, not before now. */
  function freeOf(pid: string, from: number, to: number, except?: string): [number, number][] {
    const rota = f.rota[pid] ?? {};
    const out: [number, number][] = [];
    for (let day = localParts(from, ZONE).date; day <= localParts(to, ZONE).date; day = addDays(day, 1)) {
      const weekday = localParts(zonedToUtc(day, 720, ZONE), ZONE).day;
      for (const [a, b] of rota[weekday] ?? []) {
        let s = Math.max(zonedToUtc(day, minutes(a), ZONE), now(), from);
        const e = Math.min(zonedToUtc(day, minutes(b), ZONE), to);
        const busy = state.appointments.filter((x) => live(x) && x.id !== except && x.practitioner.id === pid && Date.parse(x.finish_time) > s && Date.parse(x.start_time) < e).sort((x, y) => Date.parse(x.start_time) - Date.parse(y.start_time));
        for (const x of busy) {
          if (Date.parse(x.start_time) > s) out.push([s, Date.parse(x.start_time)]);
          s = Math.max(s, Date.parse(x.finish_time));
        }
        if (e > s) out.push([s, e]);
      }
    }
    return out;
  }
  const fits = (pid: string, start: number, length: number, except?: string) => freeOf(pid, start, start + length, except).some(([s, e]) => s <= start && e >= start + length);

  const appointmentOut = (a: any) => a; // eslint-disable-line @typescript-eslint/no-explicit-any

  async function handle(c: Call): Promise<Response> {
    const q = c.query;
    const p = c.path;
    if (c.method === "GET" && p === "/practice") return answer(200, { data: f.practice });
    if (c.method === "GET" && p === "/sites") return page(f.sites, q);
    if (c.method === "GET" && p === "/practitioners") {
      const active = q.get("is_active");
      return page(f.practitioners.filter((x) => (active === null || String(x.active) === active) && (!q.get("site_id") || x.site_id === q.get("site_id"))).map(({ active: _a, ...x }) => x), q);
    }
    if (c.method === "GET" && p === "/appointment_reasons") return page(f.reasons.filter((x) => q.get("is_active") === null || String(x.is_active) === q.get("is_active")), q);
    if (c.method === "GET" && p === "/appointment_cancellation_reasons") return page(f.cancellationReasons, q);
    if (c.method === "GET" && p === "/practitioners/availabilities") {
      const ids = q.getAll("practitioner_ids[]");
      const df = q.get("date_from");
      const dt = q.get("date_to");
      if (!ids.length || !df || !dt) return problem(422, "Validation Error", "date_from, date_to and practitioner_ids[] are required", p);
      const today = localParts(now(), ZONE).date;
      if (df < today || dt < df) return problem(422, "Validation Error", "date_from and date_to must be today or later, date_from on or before date_to", p);
      if (Date.parse(dt) - Date.parse(df) > 6 * 86_400_000) return problem(422, "Validation Error", "The date range must not exceed one week", p);
      const rows = ids.flatMap((pid) => freeOf(pid, zonedToUtc(df, 0, ZONE), zonedToUtc(addDays(dt, 1), 0, ZONE)).map(([s, e]) => ({ start_time: new Date(s).toISOString().replace(".000Z", "+00:00"), finish_time: new Date(e).toISOString().replace(".000Z", "+00:00"), practitioner_id: pid })));
      return page(rows, q);
    }
    if (c.method === "GET" && p === "/patients/search") {
      const email = (q.get("email_address") ?? "").toLowerCase();
      return page(f.patients.filter((x) => !email || (x.email_address ?? "").toLowerCase().startsWith(email)), q);
    }
    if (c.method === "POST" && p === "/appointments") {
      const b = c.body ?? {};
      const pat = f.patients.find((x) => x.id === b.patient_id);
      const doc = f.practitioners.find((x) => x.id === b.practitioner_id);
      const reason = f.reasons.find((x) => x.id === b.reason_id);
      if (!pat || !pat.is_active || pat.is_appointment_booking_prevented) return problem(422, "Validation Error", "patient_id is not bookable", p);
      if (!doc || !doc.active) return problem(422, "Validation Error", "practitioner_id is not an active practitioner", p);
      if (!reason || !reason.is_active) return problem(422, "Validation Error", "reason_id is not an active appointment reason", p);
      const start = Date.parse(b.start_time);
      const length = Number(b.duration_minutes ?? 10);
      if (Number.isNaN(start) || start < now()) return problem(422, "Validation Error", "start_time must not be in the past", p);
      if (!Number.isInteger(length) || length < 10 || length > 120) return problem(422, "Validation Error", "duration_minutes", p);
      if (!fits(doc.id, start, length * 60_000)) return problem(422, "Validation Error", "The appointment conflicts with the practitioner's schedule", p);
      const at = new Date(now()).toISOString().replace(".000Z", "Z");
      const made = {
        id: randomUUID(), created_at: at, updated_at: at, patient: { id: pat.id, first_name: pat.first_name, middle_name: null, last_name: pat.last_name },
        start_time: new Date(start).toISOString().replace(".000Z", "Z"), finish_time: new Date(start + length * 60_000).toISOString().replace(".000Z", "Z"), duration_minutes: length,
        reason: { id: reason.id, name: reason.name }, notes: b.notes ?? null, practitioner: { id: doc.id, name: doc.name }, site_id: doc.site_id, state: "Pending", cancelled_at: null, payment_plan_id: null, fee_schedule_id: null, room_id: b.room_id ?? null,
      };
      state.appointments.push(made);
      return answer(201, { data: appointmentOut(made) });
    }
    if (c.method === "GET" && p === "/appointments") {
      const from = q.get("start_time_from") ? Date.parse(q.get("start_time_from")!) : -Infinity;
      const to = q.get("start_time_to") ? Date.parse(q.get("start_time_to")!) : Infinity;
      return page(state.appointments.filter((a) => (!q.get("patient_id") || a.patient.id === q.get("patient_id")) && (!q.get("practitioner_id") || a.practitioner.id === q.get("practitioner_id")) && Date.parse(a.start_time) >= from && Date.parse(a.start_time) <= to).map(appointmentOut), q);
    }
    const one = /^\/appointments\/([^/]+)(\/cancel)?$/.exec(p);
    if (one) {
      const a = state.appointments.find((x) => x.id === decodeURIComponent(one[1]));
      if (!a) return problem(404, "Not Found", "Appointment not found", p);
      if (c.method === "GET" && !one[2]) return answer(200, { data: appointmentOut(a) });
      if (c.method === "PATCH" && !one[2]) {
        const start = Date.parse(c.body?.start_time);
        if (Number.isNaN(start)) return problem(422, "Validation Error", "start_time", p);
        if (!fits(a.practitioner.id, start, a.duration_minutes * 60_000, a.id)) return problem(422, "Validation Error", "The appointment conflicts with the practitioner's schedule", p);
        Object.assign(a, { start_time: new Date(start).toISOString().replace(".000Z", "Z"), finish_time: new Date(start + a.duration_minutes * 60_000).toISOString().replace(".000Z", "Z"), updated_at: new Date(now()).toISOString().replace(".000Z", "Z") });
        return answer(200, { data: appointmentOut(a) });
      }
      if (c.method === "POST" && one[2]) {
        if (!["Pending", "Confirmed"].includes(a.state)) return problem(422, "Validation Error", `An appointment in state ${a.state} cannot be cancelled`, p);
        if (!f.cancellationReasons.some((r) => r.id === c.body?.cancellation_reason_id && r.is_active)) return problem(422, "Validation Error", "cancellation_reason_id", p);
        Object.assign(a, { state: "Cancelled", cancelled_at: new Date(now()).toISOString().replace(".000Z", "Z"), updated_at: new Date(now()).toISOString().replace(".000Z", "Z") });
        return answer(204);
      }
    }
    return problem(404, "Not Found", "No such operation", p);
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Dentally was asked for another address: ${new URL(u).origin}`);
    const url = new URL(u);
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/v2/, ""), query: url.searchParams, headers: Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault && !fault.lose) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return problem(fault.status, "Fault", "fault");
    }
    let res: Response;
    if (call.method === "POST" && call.path === "/oauth/token") {
      const b = call.body ?? {};
      if (b.grant_type !== "client_credentials" || b.audience !== "https://api.dentally.co" || state.clients.get(b.client_id) !== b.client_secret) res = answer(401, { error: "access_denied", error_description: "Unauthorized" });
      else {
        const token = `eyJ${randomBytes(24).toString("base64url")}`;
        state.tokens.set(token, b.client_id);
        res = answer(200, { access_token: token, token_type: "Bearer", expires_in: 86_400, scope: "appointment:read appointment:write patient:read practitioner:read practitioner:availability:read site:read" });
      }
    } else {
      const auth = /^Bearer (.+)$/.exec(call.headers.authorization ?? "")?.[1];
      const who = auth ? state.tokens.get(auth) : undefined;
      if (!who) res = problem(401, "Unauthorized", "Missing or invalid bearer token");
      else if (call.headers["dentally-api-version"] !== API_VERSION) res = problem(400, "Bad Request", `Dentally-API-Version must be ${API_VERSION} (stand-in)`);
      else if (!state.granted.has(`${who} ${call.headers["x-practice-id"]}`)) res = problem(403, "Forbidden", "Not authorised for this practice");
      else res = await handle(call);
    }
    if (fault?.lose) {
      fault.times--;
      // Dentally did the work, and its answer never arrived.
      throw new TypeError("connection reset");
    }
    return res;
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Dentally sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Dentally, and its answer is lost. */
  const lose = (match: (c: Call) => boolean) => faults.push({ status: 0, times: 1, match, lose: true });
  return { fetch, state, calls, fail, lose };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

export function env(over: Env = {}): Env {
  const keys = createCaller({ baseUrl: BASE, listing: "x", key: bizplugKey, kid: "bizplug-test" });
  return {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(keys.jwks),
    ...over,
  };
}

export const FIELDS = { practice_id: PRACTICE, client_id: CLIENT.id, client_secret: CLIENT.secret, services: "Examination=20, Scale and polish=30", site: "Leeds Road" };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+44 7700 900123", timezone: "Europe/London", language: "en" };

/** The adapter against a stand-in Dentally, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; den?: ReturnType<typeof fakeDentally> } = {}) {
  const time = opts.time ?? clock();
  const den = opts.den ?? fakeDentally({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createDentally(e, { store, now: time.now, fetch: den.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, den, store, time, bizplug, stranger, connect, env: e };
}
