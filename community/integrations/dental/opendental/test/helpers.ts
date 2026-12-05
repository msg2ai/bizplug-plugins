/**
 * A stand-in for Open Dental's API (Remote mode), answering with the documented shapes and field names of the
 * resource pages at https://www.opendental.com/site/apispecification.html: Preferences, AppointmentTypes, Providers,
 * Definitions, Appointments (GET single and multiple, GET Slots, POST, PUT, PUT Break) and Patients (GET, POST).
 * Date-times are the practice's local `yyyy-MM-dd HH:mm:ss`; booleans are the strings "true" and "false". It computes
 * open periods from each provider's weekly hours and the Scheduled appointments, as Open Dental does in principle; it
 * is not Open Dental. Like Open Dental (as far as its docs say), POST /appointments does not refuse a time that is
 * already taken. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, addDays, createCaller, localParts, zonedToUtc, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createOpenDental } from "../src/app.ts";

/** Thursday 2027-03-11, 10:00 in Chicago (UTC-6); the clocks go forward on Sunday the 14th. */
export const NOW = Date.parse("2027-03-11T16:00:00Z");
export const API = "https://api.opendental.com/api/v1";
export const BASE = "https://adapters.example";
export const ZONE = "America/Chicago";
/** Not real keys: the stand-in's. */
export const DEVELOPER_KEY = "StandInDeveloperKey01";
export const CUSTOMER_KEY = "StandInCustomerKey01";
export const FIELDS = { customer_key: CUSTOMER_KEY, time_zone: ZONE };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 312 555 0101", timezone: ZONE, language: "en" };
/** Monday 2027-03-15, 08:00 in Chicago, now on summer time (UTC-5): the first time of the day. */
export const MONDAY_8 = "2027-03-15T13:00:00Z";

export type Call = { method: string; path: string; query: Record<string, string>; auth: string; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const two = (n: number) => String(n).padStart(2, "0");
const local = (ms: number) => {
  const p = localParts(ms, ZONE);
  return `${p.date} ${two(Math.floor(p.minutes / 60))}:${two(p.minutes % 60)}:${two(p.seconds)}`;
};
const fromLocal = (s: string) => zonedToUtc(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)), ZONE);
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function fixtures() {
  return {
    prefs: [{ PrefNum: 1, PrefName: "PracticeTitle", ValueString: "Lakeside Family Dental" }],
    types: [
      { AppointmentTypeNum: 1, AppointmentTypeName: "Check-up and cleaning", appointmentTypeColor: "0,128,255", IsHidden: "false", Pattern: "/XXXXXXX/", CodeStr: "D0120,D1110", CodeStrRequired: "", RequiredProcCodesNeeded: "None", BlockoutTypes: "" },
      { AppointmentTypeNum: 2, AppointmentTypeName: "New patient exam", appointmentTypeColor: "0,0,0", IsHidden: "false", Pattern: "//XXXX//", CodeStr: "D0150", CodeStrRequired: "", RequiredProcCodesNeeded: "None", BlockoutTypes: "" },
      { AppointmentTypeNum: 3, AppointmentTypeName: "Staff meeting", appointmentTypeColor: "0,0,0", IsHidden: "true", Pattern: "XXXXXXXXXXXX", CodeStr: "", CodeStrRequired: "", RequiredProcCodesNeeded: "None", BlockoutTypes: "" },
      { AppointmentTypeNum: 4, AppointmentTypeName: "Emergency", appointmentTypeColor: "255,0,0", IsHidden: "false", Pattern: "", CodeStr: "", CodeStrRequired: "", RequiredProcCodesNeeded: "None", BlockoutTypes: "" },
    ],
    providers: [
      { ProvNum: 1, Abbr: "DOC1", ItemOrder: 0, LName: "Lopez", FName: "Maria", MI: "", Suffix: "DDS", IsSecondary: "false", IsHidden: "false", IsNotPerson: "false", ProvStatus: "Active", PreferredName: "Dr. Maria Lopez" },
      { ProvNum: 2, Abbr: "HYG1", ItemOrder: 1, LName: "Bently", FName: "Bruce", MI: "", Suffix: "", IsSecondary: "true", IsHidden: "false", IsNotPerson: "false", ProvStatus: "Active", PreferredName: "" },
      { ProvNum: 3, Abbr: "OLD", ItemOrder: 2, LName: "Gone", FName: "Former", MI: "", Suffix: "", IsSecondary: "false", IsHidden: "true", IsNotPerson: "false", ProvStatus: "Active", PreferredName: "" },
      { ProvNum: 4, Abbr: "CHAIR", ItemOrder: 3, LName: "Chair", FName: "Hygiene", MI: "", Suffix: "", IsSecondary: "true", IsHidden: "false", IsNotPerson: "true", ProvStatus: "Active", PreferredName: "" },
    ],
    confirmations: [
      { DefNum: 19, Category: 2, ItemOrder: 0, ItemName: "Not Called", ItemValue: "", ItemColor: "0,0,0", IsHidden: "false" },
      { DefNum: 20, Category: 2, ItemOrder: 1, ItemName: "Unconfirmed", ItemValue: "", ItemColor: "0,0,0", IsHidden: "false" },
      { DefNum: 21, Category: 2, ItemOrder: 2, ItemName: "Appointment Confirmed", ItemValue: "", ItemColor: "0,0,0", IsHidden: "false" },
    ],
    /** Each provider's weekly hours, in their one operatory; the practice's default provider is 1. */
    hours: {
      1: { op: 1, days: { mon: [["08:00", "12:00"], ["13:00", "17:00"]], tue: [["08:00", "12:00"], ["13:00", "17:00"]], wed: [["08:00", "12:00"], ["13:00", "17:00"]], thu: [["08:00", "12:00"], ["13:00", "17:00"]], fri: [["08:00", "12:00"]], sat: [["09:00", "11:00"]], sun: [["09:00", "11:00"]] } },
      2: { op: 2, days: { mon: [["09:00", "15:00"]], tue: [["09:00", "15:00"]], wed: [["09:00", "15:00"]], thu: [["09:00", "15:00"]] } },
    } as Record<number, { op: number; days: Record<string, string[][]> }>,
    patients: [{ PatNum: 11, LName: "Silva", FName: "Ana", MiddleI: "", Preferred: "", PatStatus: "Patient", Gender: "Female", Position: "Single", Birthdate: "1990-04-02", Email: "ana@example.com", WirelessPhone: "", Guarantor: 11 }] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeOpenDental(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, appointments: [] as any[], customerKeys: new Set([CUSTOMER_KEY]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let nextApt = 900;
  let nextPat = 40;
  const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" } });
  const stamp = () => ({ serverDateTime: local(now()) });
  const length = (pattern: string) => pattern.length * 5 * 60_000;
  const busy = (prov: number, from: number, to: number) =>
    state.appointments.some((a) => a.AptStatus === "Scheduled" && a.ProvNum === prov && fromLocal(a.AptDateTime) < to && fromLocal(a.AptDateTime) + length(a.Pattern) > from);

  /** Open periods of one provider on local days `from` to `to`, at least `len` minutes long, from now on. */
  function open(prov: number, from: string, to: string, len: number) {
    const h = f.hours[prov];
    const out: { DateTimeStart: string; DateTimeEnd: string; ProvNum: number; OpNum: number }[] = [];
    if (!h) return out;
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const weekday = DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
      for (const [a, b] of h.days[weekday] ?? []) {
        // Five-minute steps through the window: runs of free time are the periods.
        let start: number | null = null;
        const end = zonedToUtc(day, minutes(b), ZONE);
        for (let t = zonedToUtc(day, minutes(a), ZONE); t <= end; t += 5 * 60_000) {
          const free = t < end && t >= now() && !busy(prov, t, t + 5 * 60_000);
          if (free && start === null) start = t;
          if (!free && start !== null) {
            if (t - start >= len * 60_000) out.push({ DateTimeStart: local(start), DateTimeEnd: local(t), ProvNum: prov, OpNum: h.op });
            start = null;
          }
        }
      }
    }
    return out;
  }

  const appointmentOut = (a: any) => ({ ...a, ...stamp() }); // eslint-disable-line @typescript-eslint/no-explicit-any

  function handle(c: Call): Response {
    const q = c.query;
    if (c.method === "GET" && c.path === "/preferences") return answer(200, f.prefs.filter((p) => !q.PrefName || p.PrefName === q.PrefName));
    if (c.method === "GET" && c.path === "/appointmenttypes") return answer(200, f.types);
    if (c.method === "GET" && c.path === "/providers") return answer(200, f.providers.map((p) => ({ ...p, ...stamp() })));
    if (c.method === "GET" && c.path === "/definitions") return answer(200, q.Category === "2" ? f.confirmations : []);
    if (c.method === "GET" && c.path === "/appointments/Slots") {
      const start = q.dateStart ?? q.date;
      const end = q.dateEnd ?? q.date;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(end ?? "")) return answer(400, "dateStart and dateEnd must be yyyy-MM-dd.");
      const prov = q.ProvNum ? Number(q.ProvNum) : 1;
      return answer(200, open(prov, start, end, Number(q.lengthMinutes ?? 0)));
    }
    if (c.method === "GET" && c.path === "/patients") {
      const starts = (v: string, w?: string) => !w || v.toLowerCase().startsWith(w.toLowerCase());
      return answer(200, state.patients.filter((p) => starts(p.LName, q.LName) && starts(p.FName, q.FName) && (!q.Email || p.Email.toLowerCase() === q.Email.toLowerCase())));
    }
    if (c.method === "POST" && c.path === "/patients") {
      const b = c.body ?? {};
      if (typeof b.LName !== "string" || !b.LName || typeof b.FName !== "string" || !b.FName) return answer(400, "LName and FName are required.");
      const p = { PatNum: nextPat++, LName: b.LName, FName: b.FName, MiddleI: "", Preferred: "", PatStatus: "Patient", Gender: "Unknown", Position: "Single", Birthdate: "0001-01-01", Email: b.Email ?? "", WirelessPhone: b.WirelessPhone ?? "", Guarantor: 0 };
      p.Guarantor = p.PatNum;
      state.patients.push(p);
      return answer(201, { ...p, ...stamp() });
    }
    if (c.method === "GET" && c.path === "/appointments") {
      return answer(200, state.appointments.filter((a) => (!q.PatNum || String(a.PatNum) === q.PatNum) && (!q.date || a.AptDateTime.startsWith(q.date))).map(appointmentOut));
    }
    if (c.method === "POST" && c.path === "/appointments") {
      const b = c.body ?? {};
      if (!state.patients.some((p) => p.PatNum === b.PatNum)) return answer(400, "PatNum is invalid.");
      if (!Number.isInteger(b.Op) || b.Op <= 0) return answer(400, "Op is required.");
      if (typeof b.AptDateTime !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(b.AptDateTime)) return answer(400, "AptDateTime is required.");
      const type = f.types.find((t) => t.AppointmentTypeNum === b.AppointmentTypeNum);
      const a = {
        AptNum: nextApt++, PatNum: b.PatNum, AptStatus: b.AptStatus ?? "Scheduled", Pattern: b.Pattern ?? (type?.Pattern || "/XX/"), Confirmed: b.Confirmed ?? 19, confirmed: "Not Called",
        TimeLocked: "false", Op: b.Op, Note: b.Note ?? "", ProvNum: b.ProvNum ?? 1, provAbbr: "", ProvHyg: 0, AptDateTime: b.AptDateTime, NextAptNum: 0, UnschedStatus: 0,
        IsNewPatient: b.IsNewPatient ?? "false", ProcDescript: "", ClinicNum: 0, IsHygiene: "false", DateTStamp: local(now()), DateTimeArrived: "0001-01-01 00:00:00",
        Priority: "Normal", AppointmentTypeNum: b.AppointmentTypeNum ?? 0, colorOverride: "0,0,0",
      };
      state.appointments.push(a);
      return answer(201, appointmentOut(a));
    }
    const one = /^\/appointments\/(\d+)(\/Break)?$/.exec(c.path);
    if (one) {
      const a = state.appointments.find((x) => x.AptNum === Number(one[1]));
      if (!a) return answer(404, "Appointment not found.");
      if (c.method === "GET" && !one[2]) return answer(200, appointmentOut(a));
      if (c.method === "PUT" && one[2]) {
        if (a.AptStatus !== "Scheduled") return answer(400, "Only Scheduled appointments can be broken.");
        if (c.body?.sendToUnscheduledList !== "true" && c.body?.sendToUnscheduledList !== "false") return answer(400, "sendToUnscheduledList is required.");
        a.AptStatus = c.body.sendToUnscheduledList === "true" ? "UnschedList" : "Broken";
        return answer(200, appointmentOut(a));
      }
      if (c.method === "PUT") {
        for (const k of ["AptDateTime", "Op", "ProvNum", "AptStatus", "Confirmed", "Note"]) if (c.body?.[k] !== undefined) a[k] = c.body[k];
        return answer(200, appointmentOut(a));
      }
    }
    return answer(404, "Not found.");
  }

  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Open Dental was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/api\/v1/, ""), query: Object.fromEntries(url.searchParams), auth: init.headers.authorization ?? "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const auth = /^ODFHIR ([^/]+)\/(.+)$/.exec(call.auth);
    if (!auth || auth[1] !== DEVELOPER_KEY || !state.customerKeys.has(auth[2])) return answer(401, "Invalid Authorization header.");
    if (init.headers["content-type"] !== "application/json") return answer(400, "Content-Type must be application/json.");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, "fault");
    }
    return handle(call);
  };
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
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
    OPENDENTAL_DEVELOPER_KEY: DEVELOPER_KEY,
    ...over,
  };
}

/** The adapter against a stand-in Open Dental, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; od?: ReturnType<typeof fakeOpenDental> } = {}) {
  const time = opts.time ?? clock();
  const od = opts.od ?? fakeOpenDental({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createOpenDental(e, { store, now: time.now, fetch: od.fetch });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, od, store, time, bizplug, stranger, connect, env: e };
}
