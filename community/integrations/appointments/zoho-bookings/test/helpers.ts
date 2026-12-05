/**
 * A stand-in for Zoho Bookings API v1 and Zoho's OAuth token endpoint, answering with the documented shapes (the
 * reference pages under https://www.zoho.com/bookings/help/api/v1/: workspaces, services, staffs, availableslots,
 * appointment, getappointment, fetchappointment, updateappointment, rescheduleappointment; and Zoho OAuth's token
 * page). It computes open times from each staff member's weekly hours, the service's length, a notice and the
 * appointments it holds; it is not Zoho. Where Zoho's docs do not show a refusal, it answers as the README's
 * "To verify" assumes: `{ response: { status: "success", returnvalue: { status: "failure", message } } }`.
 * Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createCaller, localParts, MemoryKv, zonedToUtc, addDays, type Env, type Kv } from "../../../kit/src/index.ts";
import { createZohoBookings } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Brussels (UTC+1): the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const BASE = "https://adapters.example";
export const ZONE = "Europe/Brussels";
/** The stand-in account is in Zoho's EU data centre. */
export const ACCOUNTS = "https://accounts.zoho.eu";
export const API = "https://www.zohoapis.eu/bookings/v1/json";
/** Not real credentials: the stand-in's. */
export const CLIENT_ID = "1000.STANDINCLIENT00000000000000000";
export const CLIENT_SECRET = "standinsecret000000000000000000000000000000";
export const REFRESH = "1000.standinrefresh00000000000000.0000000000000000000000000000000";
export const GRANT = "1000.standingrant000000000000000.00000000000000000000000000000000";

export const WS = "4100000000000001";
export const CHECKUP = "4100000000000101";
export const CONSULT = "4100000000000102";
export const YOGA = "4100000000000103";
export const PANEL = "4100000000000104";
export const AN = "4100000000000201";
export const BRAM = "4100000000000202";

export type Call = { method: string; host: string; path: string; query: Record<string, string>; form: Record<string, string>; token: string | null };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const zDate = (date: string) => `${date.slice(8, 10)}-${MONTHS[Number(date.slice(5, 7)) - 1]}-${date.slice(0, 4)}`;
const zDateTime = (ms: number) => {
  const p = localParts(ms, ZONE);
  return `${zDate(p.date)} ${pad(Math.floor(p.minutes / 60))}:${pad(p.minutes % 60)}:00`;
};
/** "29-Mar-2027 09:00:00" in Brussels, strictly; NaN otherwise. */
const readDateTime = (t: string) => {
  const m = /^(\d{2})-([A-Z][a-z]{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(t ?? "");
  if (!m || !MONTHS.includes(m[2])) return NaN;
  return zonedToUtc(`${m[3]}-${pad(MONTHS.indexOf(m[2]) + 1)}-${m[1]}`, Number(m[4]) * 60 + Number(m[5]), ZONE);
};
const readDate = (t: string) => {
  const m = /^(\d{2})-([A-Z][a-z]{2})-(\d{4})$/.exec(t ?? "");
  return m && MONTHS.includes(m[2]) ? `${m[3]}-${pad(MONTHS.indexOf(m[2]) + 1)}-${m[1]}` : null;
};

export function fixtures() {
  return {
    workspaces: [{ name: "Studio Dental Gent", id: WS, embed_url: "https://studiodental.zohobookings.eu/portal-embed#/4100000000000001" }],
    services: [
      { duration: "45 mins", buffertime: "0 mins", embed_url: "https://studiodental.zohobookings.eu/portal-embed#/4100000000000101", service_type: "APPOINTMENT", price: "65.00", assigned_staffs: [AN, BRAM], name: "Check-up and cleaning", let_customer_select_staff: true, description: "Exam, <b>scale</b> and polish.", currency: "EUR", id: CHECKUP, assigned_workspace: WS },
      { duration: "30 mins", buffertime: "0 mins", embed_url: "https://studiodental.zohobookings.eu/portal-embed#/4100000000000102", service_type: "APPOINTMENT", price: 0, assigned_staffs: [AN], name: "Implant consultation", let_customer_select_staff: false, description: "", currency: "EUR", id: CONSULT, assigned_workspace: WS },
      { duration: "1 hour", buffertime: "0 mins", embed_url: "https://studiodental.zohobookings.eu/portal-embed#/4100000000000103", service_type: "CLASS", price: 0, assigned_staffs: [BRAM], name: "Brushing class for kids", let_customer_select_staff: false, description: "", currency: "EUR", id: YOGA, assigned_workspace: WS },
      { duration: "60 mins", buffertime: "0 mins", embed_url: "https://studiodental.zohobookings.eu/portal-embed#/4100000000000104", service_type: "COLLECTIVE", price: 0, assigned_groups: [{ id: "g1", staffs: [AN, BRAM] }], name: "Treatment plan panel", let_customer_select_staff: false, description: "", currency: "EUR", id: PANEL, assigned_workspace: WS },
    ],
    staffs: [
      { id: AN, name: "Dr. An Peeters", email: "an@studio.example", designation: "Dentist", role: "Admin", gender: "Female", phone_number: "+32 9 123 45 67", photo: "", additional_information: "", embed_url: "", assigned_services: [CHECKUP, CONSULT, PANEL], assigned_workspaces: [WS] },
      { id: BRAM, name: "Bram Claes", email: "bram@studio.example", designation: "Hygienist", role: "Staff", gender: "Male", phone_number: "", photo: "", additional_information: "", embed_url: "", assigned_services: [CHECKUP, YOGA, PANEL], assigned_workspaces: [WS] },
    ],
    /** Weekly hours per staff member, local to Brussels. */
    hours: {
      [AN]: [["09:00", "12:30"], ["13:30", "17:00"]],
      [BRAM]: [["09:00", "13:00"]],
    } as Record<string, [string, string][]>,
    /** Zoho's "Time Format" setting: slots as "09:00" or as "09:00 AM". */
    twelveHour: false,
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const NOTICE_MS = 120 * 60_000;

/** The stand-in. `state` is what it holds now; `calls` every request, token requests included. */
export function fakeZoho(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = { ...f, appointments: [] as any[], access: new Map<string, number>(), refreshes: 0, grants: new Set([GRANT]), refreshTokens: new Set([REFRESH]) };
  let next = 1;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ok = (returnvalue: unknown) => answer(200, { response: { returnvalue, status: "success" } });
  const okLog = (returnvalue: unknown) => answer(200, { response: { returnvalue, logMessage: [], status: "success" } });
  const failure = (message: string) => answer(200, { response: { returnvalue: { status: "failure", message }, status: "success" } });
  const service = (id: string) => f.services.find((s) => s.id === id);
  const lengthOf = (s: { duration: string }) => (s.duration === "1 hour" ? 60 : Number(s.duration.split(" ")[0]));
  const blocking = (a: { status: string }) => a.status === "upcoming" || a.status === "pending";

  /** Open start times of a service for one staff member on one local date. */
  function open(serviceId: string, staffId: string, date: string, except?: string): number[] {
    const s = service(serviceId)!;
    const length = lengthOf(s);
    const weekday = localParts(zonedToUtc(date, 720, ZONE), ZONE).day;
    if (weekday === "sat" || weekday === "sun") return [];
    const out: number[] = [];
    for (const [from, to] of f.hours[staffId] ?? []) {
      for (let m = minutes(from); m + length <= minutes(to); m += length) {
        const at = zonedToUtc(date, m, ZONE);
        if (localParts(at, ZONE).minutes !== m) continue;
        if (at < now() + NOTICE_MS) continue;
        if (state.appointments.some((a) => a.booking_id !== except && a.staff_id === staffId && blocking(a) && a._start < at + length * 60_000 && a._end > at)) continue;
        out.push(at);
      }
    }
    return out;
  }
  const isOpen = (serviceId: string, staffId: string, at: number, except?: string) => open(serviceId, staffId, localParts(at, ZONE).date, except).includes(at);
  const show = (at: number) => {
    const m = localParts(at, ZONE).minutes;
    if (!f.twelveHour) return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    const h = Math.floor(m / 60);
    return `${pad(h % 12 === 0 ? 12 : h % 12)}:${pad(m % 60)} ${h < 12 ? "AM" : "PM"}`;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const view = (a: any) => {
    const { _start, _end, ...rest } = a;
    return { ...rest, start_time: zDateTime(_start), end_time: zDateTime(_end) };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const listed = (a: any) => ({ ...view(a), iso_start_time: new Date(a._start).toISOString().replace(/\.000Z$/, "+00:00"), iso_end_time: new Date(a._end).toISOString().replace(/\.000Z$/, "+00:00") });

  function tokenCall(c: Call): Response {
    const g = c.form.grant_type;
    if (c.form.client_id !== CLIENT_ID) return answer(200, { error: "invalid_client" });
    if (c.form.client_secret !== CLIENT_SECRET) return answer(200, { error: "invalid_client_secret" });
    const issue = () => {
      const t = `1000.${randomBytes(16).toString("hex")}.${randomBytes(16).toString("hex")}`;
      state.access.set(t, now() + 3600_000);
      return t;
    };
    if (g === "refresh_token") {
      if (!state.refreshTokens.has(c.form.refresh_token)) return answer(200, { error: "invalid_code" });
      state.refreshes++;
      return answer(200, { access_token: issue(), api_domain: "https://www.zohoapis.eu", token_type: "Bearer", expires_in: 3600 });
    }
    if (g === "authorization_code") {
      if (!state.grants.delete(c.form.code)) return answer(200, { error: "invalid_code" });
      return answer(200, { access_token: issue(), refresh_token: REFRESH, api_domain: "https://www.zohoapis.eu", token_type: "Bearer", expires_in: 3600 });
    }
    return answer(400, { error: "unsupported_grant_type" });
  }

  async function handle(c: Call): Promise<Response> {
    const q = c.method === "GET" ? c.query : c.form;
    if (c.method === "GET" && c.path === "workspaces") return ok({ data: f.workspaces });
    if (c.method === "GET" && c.path === "services") return q.workspace_id === WS ? ok({ data: f.services }) : failure("Invalid workspace");
    if (c.method === "GET" && c.path === "staffs") return ok({ data: f.staffs });
    if (c.method === "GET" && c.path === "availableslots") {
      const s = service(q.service_id);
      const date = readDate(q.selected_date);
      if (!s || !q.staff_id || !date) return failure("Invalid input");
      if (!(s.assigned_staffs ?? []).includes(q.staff_id)) return failure("Staff not assigned to this service");
      const times = open(s.id, q.staff_id, date).map(show);
      return ok({ reponse: true, data: times.length ? times : "Slots Not Available", time_zone: ZONE });
    }
    if (c.method === "POST" && c.path === "appointment") {
      const s = service(q.service_id);
      if (!s || !(s.assigned_staffs ?? []).includes(q.staff_id)) return failure("Invalid service or staff");
      const at = readDateTime(q.from_time);
      if (Number.isNaN(at)) return failure("Invalid from_time");
      let customer: { name?: string; email?: string; phone_number?: string };
      try {
        customer = JSON.parse(q.customer_details);
      } catch {
        return failure("Invalid customer_details");
      }
      if (!customer?.name || !customer?.email) return failure("Customer name and email are mandatory");
      if (!isOpen(s.id, q.staff_id, at)) return failure("Slot not available");
      const staff = f.staffs.find((p) => p.id === q.staff_id)!;
      const a = {
        _start: at, _end: at + lengthOf(s) * 60_000,
        staff_name: staff.name, customer_more_info: {}, customer_booking_start_time: zDateTime(at), customer_contact_no: customer.phone_number ?? "",
        booked_on: zDateTime(now()), booking_id: `#SD-${String(next++).padStart(5, "0")}`, workspace_id: WS, duration: s.duration, service_id: s.id, staff_id: staff.id,
        cost_paid: "0.00", currency: s.currency, workspace_name: f.workspaces[0].name, cost: String(s.price), service_name: s.name, time_zone: q.timezone || ZONE, due: String(s.price),
        email: customer.email, customer_email: customer.email, customer_name: customer.name, booking_type: "appointment", name: customer.name, notes: q.notes ?? "",
        summary_url: "https://studiodental.zohobookings.eu/#/customer/summary", customer_booking_time_zone: q.timezone || ZONE, status: "upcoming",
      };
      state.appointments.push(a);
      return okLog(view(a));
    }
    if (c.method === "GET" && c.path === "getappointment") {
      const a = state.appointments.find((x) => x.booking_id === q.booking_id);
      return a ? okLog(view(a)) : failure("Invalid booking id");
    }
    if (c.method === "POST" && c.path === "fetchappointment") {
      const from = q.from_time ? readDateTime(q.from_time) : -Infinity;
      const to = q.to_time ? readDateTime(q.to_time) : Infinity;
      const rows = state.appointments.filter((a) => (!q.service_id || a.service_id === q.service_id) && (!q.staff_id || a.staff_id === q.staff_id) && (!q.customer_email || a.customer_email.includes(q.customer_email)) && a._start >= from && a._start <= to);
      return ok({ response: rows.map(listed), next_page_available: false, page: 1 });
    }
    if (c.method === "POST" && c.path === "updateappointment") {
      const a = state.appointments.find((x) => x.booking_id === q.booking_id);
      if (!a) return failure("Invalid booking id");
      if (q.action !== "cancel" && q.action !== "completed" && q.action !== "noshow") return failure("Invalid action");
      if (a.status === "cancel") return failure("Appointment already cancelled");
      a.status = q.action;
      return okLog(view(a));
    }
    if (c.method === "POST" && c.path === "rescheduleappointment") {
      const a = state.appointments.find((x) => x.booking_id === q.booking_id);
      if (!a) return failure("Invalid booking id");
      if (a.status !== "upcoming" && a.status !== "pending") return failure("This appointment cannot be rescheduled");
      const staffId = q.staff_id || a.staff_id;
      const at = q.start_time ? readDateTime(q.start_time) : a._start;
      if (Number.isNaN(at) || !isOpen(a.service_id, staffId, at, a.booking_id)) return failure("Slot not available");
      const length = a._end - a._start;
      Object.assign(a, { _start: at, _end: at + length, staff_id: staffId, staff_name: f.staffs.find((p) => p.id === staffId)!.name });
      return okLog(view(a));
    }
    return answer(404, { code: "INVALID_URL_PATTERN" });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: any }) => {
    const url = new URL(u);
    const form: Record<string, string> = {};
    if (init.body instanceof FormData) for (const [k, v] of init.body.entries()) form[k] = String(v);
    else if (typeof init.body === "string") for (const [k, v] of new URLSearchParams(init.body)) form[k] = v;
    const auth = /^Zoho-oauthtoken (.+)$/.exec(init.headers.authorization ?? "")?.[1] ?? null;
    const isToken = `${url.origin}${url.pathname}` === `${ACCOUNTS}/oauth/v2/token`;
    // Another data centre's accounts server does not know this client (Zoho OAuth: invalid_client).
    if (!isToken && url.pathname === "/oauth/v2/token" && /^accounts\.zoho/.test(url.host)) return answer(200, { error: "invalid_client" });
    if (!isToken && !u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Zoho was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, host: url.host, path: isToken ? "oauth/v2/token" : url.pathname.replace("/bookings/v1/json/", ""), query: Object.fromEntries(url.searchParams), form, token: auth };
    calls.push(call);
    if (!isToken && init.method === "POST" && !(init.body instanceof FormData)) return failure("Expected form-data (stand-in)");
    if (!isToken && (!auth || !((state.access.get(auth) ?? 0) > now()))) return answer(401, { code: "INVALID_TOKEN", message: "invalid oauth token" });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // Zoho did the work, and its answer never arrived.
        await (isToken ? tokenCall(call) : handle(call));
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, { code: "FAULT" });
    }
    return isToken ? tokenCall(call) : handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Zoho sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Zoho, and its answer is lost. */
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

export const FIELDS = { data_centre: "eu", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: REFRESH };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels", language: "nl" };

/** The adapter against a stand-in Zoho, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; zoho?: ReturnType<typeof fakeZoho> } = {}) {
  const time = opts.time ?? clock();
  const zoho = opts.zoho ?? fakeZoho({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createZohoBookings(e, { store, now: time.now, fetch: zoho.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, zoho, store, time, bizplug, stranger, connect, env: e };
}

/** A local date `n` days after `date`. */
export const day = (date: string, n: number) => addDays(date, n);
