/**
 * A stand-in for Acuity Scheduling's API v1, answering with the documented shapes (each reference page at
 * https://developers.acuityscheduling.com/reference: me, appointment-types, calendars, forms, availability/dates,
 * availability/times, appointments and an appointment's cancel and reschedule). It computes open times from a weekly
 * schedule per calendar, the type's length, a minimum notice and the appointments it holds, as Acuity does in
 * principle; it is not Acuity. Calls are checked for HTTP Basic auth with the user id and key. Nothing here reaches
 * the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createCaller, localParts, MemoryKv, zonedToUtc, addDays, type Env, type Kv } from "../../../kit/src/index.ts";
import { createAcuity } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Brussels (UTC+1): the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const API = "https://acuityscheduling.com/api/v1";
/** Not a real account: the stand-in's. */
export const USER = "18237465";
export const KEY = "standin0000000000000000000000000";
export const BASE = "https://adapters.example";
export const ZONE = "Europe/Brussels";
const NOTICE_MIN = 120;
/** The business's rule in the stand-in: customers cannot cancel or move within two hours of the start. */
const CLOSE_MIN = 120;

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const type = (id: number, name: string, duration: number, extra: Record<string, unknown> = {}): any => ({
  id, active: "true", name, description: "", duration, price: "0.00", category: "", color: "#E3DE7D", private: false, type: "service", classSize: null,
  paddingAfter: 0, paddingBefore: 0, calendarIDs: [1], ...extra,
});

export function fixtures() {
  return {
    me: { id: Number(USER), email: "desk@studio.example", timezone: ZONE, firstDayOfWeek: 1, timeFormat: "24h", currency: "EUR", schedulingPage: "https://studio-dental.as.me/", embedCode: "<iframe></iframe>", plan: "Powerhouse", name: "Studio Dental Gent", description: "" },
    types: [
      type(101, "Check-up and cleaning", 45, { description: "Exam, <b>scale</b> and polish.", category: "Dental care", calendarIDs: [1, 2] }),
      type(102, "Implant consultation", 30, { price: "85.00", category: "Implants" }),
      type(103, "Brushing class for kids", 60, { type: "class", classSize: 6, calendarIDs: [2] }),
      type(104, "Staff meeting", 60, { private: true }),
      type(105, "Intake with insurance", 30),
      type(106, "Old service", 30, { active: "false" }),
    ],
    calendars: [
      { id: 1, name: "Dr. An Peeters", email: "", replyTo: "", description: "", location: "", timezone: ZONE },
      { id: 2, name: "Dr. Jan Claes", email: "", replyTo: "", description: "", location: "", timezone: ZONE },
    ],
    forms: [
      { id: 11, name: "Insurance", description: "", hidden: false, appointmentTypeIDs: [105], fields: [{ id: 21, name: "Insurance number", required: true, type: "textbox", options: null }] },
      { id: 12, name: "Anything else?", description: "", hidden: false, appointmentTypeIDs: [101], fields: [{ id: 22, name: "Anything we should know", required: false, type: "textarea", options: null }] },
      { id: 13, name: "Internal", description: "", hidden: true, appointmentTypeIDs: [101], fields: [{ id: 23, name: "Chart number", required: true, type: "textbox", options: null }] },
    ],
    /** Weekly hours per calendar, local to the business. */
    hours: {
      1: { mon: [["09:00", "12:30"], ["13:30", "17:00"]], tue: [["09:00", "12:30"], ["13:30", "17:00"]], wed: [["09:00", "12:30"], ["13:30", "17:00"]], thu: [["09:00", "12:30"], ["13:30", "17:00"]], fri: [["09:00", "12:30"], ["13:30", "17:00"]] },
      2: { mon: [["13:30", "17:00"]], tue: [["13:30", "17:00"]], wed: [["13:30", "17:00"]], thu: [["13:30", "17:00"]], fri: [["13:30", "17:00"]], sat: [["10:00", "12:00"]] },
    } as Record<number, Record<string, string[][]>>,
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** "2027-03-29T09:00:00+0200": an instant as Acuity writes one, in the time zone asked for. */
export function withOffset(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const local = `${p.date}T${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}:${String(p.seconds).padStart(2, "0")}`;
  const off = Math.round((Date.parse(`${local}Z`) - ms) / 60_000);
  return `${local}${off < 0 ? "-" : "+"}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}${String(Math.abs(off) % 60).padStart(2, "0")}`;
}

/** What strtotime makes of a date-time with an offset or Z (the only kind the adapter sends); NaN otherwise. */
const strtotime = (v: unknown) => {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(Z|[+-]\d{2}:?\d{2})$/.exec(String(v ?? ""));
  return m ? Date.parse(`${m[1]}${m[2] === "Z" ? "Z" : `${m[2].slice(0, 3)}:${m[2].slice(-2)}`}`) : Number.NaN;
};

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeAcuity(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, appointments: [] as any[], keys: new Set([`${USER}:${KEY}`]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let nextId = 31991639;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message: string) => answer(status, { status_code: status, message, error: code });
  const typeOf = (id: unknown) => state.types.find((t) => t.id === Number(id) && t.active !== "false");
  const live = (a: any) => !a.canceled; // eslint-disable-line @typescript-eslint/no-explicit-any

  /** Whether calendar `cal` is open for `length` minutes at `at`: its hours, the notice, its appointments. */
  function free(cal: number, at: number, length: number, except?: number): boolean {
    const p = localParts(at, ZONE);
    const windows = state.hours[cal]?.[p.day] ?? [];
    if (!windows.some(([o, c]) => p.minutes >= minutes(o) && p.minutes + length <= minutes(c))) return false;
    if (at < now() + NOTICE_MIN * 60_000) return false;
    return !state.appointments.some((a) => live(a) && a.id !== except && a.calendarID === cal && strtotime(a.datetime) < at + length * 60_000 && strtotime(a.datetime) + Number(a.duration) * 60_000 > at);
  }

  /** Open start times of a type on one business-local date, on one calendar or any of the type's. */
  function open(t: any, date: string, calendar?: number, except?: number): number[] { // eslint-disable-line @typescript-eslint/no-explicit-any
    const cals: number[] = calendar ? [calendar] : t.calendarIDs;
    const out = new Set<number>();
    for (const cal of cals) {
      const day = localParts(zonedToUtc(date, 720, ZONE), ZONE).day;
      for (const [o, c] of state.hours[cal]?.[day] ?? []) {
        for (let m = minutes(o); m + t.duration <= minutes(c); m += t.duration) {
          const at = zonedToUtc(date, m, ZONE);
          if (localParts(at, ZONE).minutes !== m) continue; // a local time the clocks skipped
          if (free(cal, at, t.duration, except)) out.add(at);
        }
      }
    }
    return [...out].sort((a, b) => a - b);
  }

  const appointmentFrom = (t: any, at: number, cal: number, b: any) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
    id: nextId++, firstName: b.firstName, lastName: b.lastName, phone: b.phone ?? "", email: b.email,
    date: localParts(at, ZONE).date, time: withOffset(at, ZONE).slice(11, 16), endTime: withOffset(at + t.duration * 60_000, ZONE).slice(11, 16),
    datetime: withOffset(at, ZONE), dateCreated: localParts(now(), ZONE).date, timezone: b.timezone ?? ZONE,
    price: t.price, paid: "no", amountPaid: "0.00", type: t.name, appointmentTypeID: t.id, addonIDs: [], classID: null, duration: String(t.duration),
    calendar: state.calendars.find((c) => c.id === cal)!.name, calendarID: cal, location: "", canClientCancel: true, canClientReschedule: true,
    certificate: null, confirmationPage: `https://acuityscheduling.com/schedule.php?owner=${USER}&id[]=x&action=appt`, formsText: "", notes: "", forms: b.fields ?? [], labels: null,
  });

  function handle(c: Call): Response {
    const q = c.query;
    if (c.method === "GET" && c.path === "/me") return answer(200, state.me);
    if (c.method === "GET" && c.path === "/appointment-types") return answer(200, state.types.filter((t) => q.includeDeleted === "true" || t.active !== "false"));
    if (c.method === "GET" && c.path === "/calendars") return answer(200, state.calendars);
    if (c.method === "GET" && c.path === "/forms") return answer(200, state.forms);
    if (c.method === "GET" && (c.path === "/availability/dates" || c.path === "/availability/times")) {
      const t = typeOf(q.appointmentTypeID);
      if (!q.appointmentTypeID) return error(400, "required_appointment_type_id", 'The parameter "appointmentTypeID" is required.');
      if (!t) return error(400, "invalid_appointment_type", `The appointment type "${q.appointmentTypeID}" does not exist.`);
      if (q.calendarID && !t.calendarIDs.includes(Number(q.calendarID))) return error(400, "invalid_calendar", `The calendar "${q.calendarID}" does not exist.`);
      const tz = q.timezone || ZONE;
      const cal = q.calendarID ? Number(q.calendarID) : undefined;
      if (c.path === "/availability/dates") {
        if (!/^\d{4}-\d{2}$/.test(q.month ?? "")) return error(400, "required_month", 'The parameter "month" is required.');
        const out: { date: string }[] = [];
        for (let d = `${q.month}-01`; d.startsWith(q.month); d = addDays(d, 1)) if (open(t, d, cal).length) out.push({ date: d });
        return answer(200, out);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(q.date ?? "")) return error(400, "required_date", 'The parameter "date" is required.');
      return answer(200, open(t, q.date, cal).map((at) => ({ time: withOffset(at, tz) })));
    }
    if (c.method === "POST" && c.path === "/appointments") {
      const b = c.body ?? {};
      if (q.admin) return error(400, "stand_in", "The stand-in does not book as an admin.");
      if (!b.firstName) return error(400, "required_first_name", 'Attribute "firstName" is required.');
      if (!b.lastName) return error(400, "required_last_name", 'Attribute "lastName" is required.');
      if (!b.email) return error(400, "required_email", 'Attribute "email" is required.');
      if (b.notes !== undefined) return error(400, "invalid_notes", "Only admins may set notes (stand-in).");
      const t = typeOf(b.appointmentTypeID);
      if (!t) return error(400, "invalid_appointment_type", `The appointment type "${b.appointmentTypeID}" does not exist.`);
      const at = strtotime(b.datetime);
      if (Number.isNaN(at)) return error(400, "invalid_datetime", `The datetime "${b.datetime}" is invalid.`);
      const missing = state.forms.find((fm) => (fm.appointmentTypeIDs ?? []).includes(t.id) && !fm.hidden && fm.fields.some((x) => x.required && !(b.fields ?? []).some((v: { id: number }) => v.id === x.id)));
      if (missing) return error(400, "required_field", `The field "${missing.fields[0].id}" is required.`);
      if (b.calendarID !== undefined && !t.calendarIDs.includes(Number(b.calendarID))) return error(400, "invalid_calendar", `The calendar "${b.calendarID}" does not exist.`);
      const cal = (b.calendarID ? [Number(b.calendarID)] : t.calendarIDs).find((x: number) => open(t, localParts(at, ZONE).date, x).includes(at));
      if (!cal) return error(400, "not_available", `The time "${b.datetime}" is not an available time slot.`);
      const made = appointmentFrom(t, at, cal, b);
      state.appointments.push(made);
      return answer(200, made);
    }
    if (c.method === "GET" && c.path === "/appointments") {
      const rows = state.appointments.filter((a) =>
        (q.showall === "true" || (q.canceled === "true" ? a.canceled : !a.canceled)) &&
        (!q.email || a.email === q.email) && (!q.appointmentTypeID || String(a.appointmentTypeID) === q.appointmentTypeID) &&
        (!q.minDate || a.date >= q.minDate) && (!q.maxDate || a.date <= q.maxDate));
      return answer(200, rows.slice(0, Number(q.max ?? 100)).map(({ canceled, ...a }) => a)); // eslint-disable-line @typescript-eslint/no-unused-vars
    }
    const one = /^\/appointments\/([^/]+)(\/cancel|\/reschedule)?$/.exec(c.path);
    if (one) {
      const a = state.appointments.find((x) => String(x.id) === decodeURIComponent(one[1]));
      if (!a) return error(404, "not_found", "The appointment was not found.");
      // A cancelled one carries noShow (the docs: "Canceled appointment responses include a noShow field").
      const shown = () => { const { canceled, ...rest } = a; return canceled ? { ...rest, noShow: Boolean(a.noShowMarked) } : rest; }; // eslint-disable-line @typescript-eslint/no-unused-vars
      if (c.method === "GET" && !one[2]) return answer(200, shown());
      const close = strtotime(a.datetime) - now() < CLOSE_MIN * 60_000;
      if (c.method === "PUT" && one[2] === "/cancel") {
        if (a.canceled) return error(400, "cancel_not_allowed", "This appointment has already been canceled (stand-in).");
        if (!a.canClientCancel) return error(400, "cancel_not_allowed", "Clients are not allowed to cancel.");
        if (close) return error(400, "cancel_too_close", "Clients cannot cancel this close to the appointment time.");
        Object.assign(a, { canceled: true });
        return answer(200, shown());
      }
      if (c.method === "PUT" && one[2] === "/reschedule") {
        if (a.canceled) return error(400, "reschedule_canceled", "Canceled appointments can't be rescheduled.");
        if (!a.canClientReschedule) return error(400, "reschedule_not_allowed", "Clients can't reschedule.");
        if (close) return error(400, "reschedule_too_close", "Too close to the appointment time.");
        const at = strtotime(c.body?.datetime);
        if (!c.body?.datetime) return error(400, "required_datetime", "datetime is required.");
        if (Number.isNaN(at)) return error(400, "invalid_datetime", "The datetime is invalid.");
        const t = typeOf(a.appointmentTypeID)!;
        const wanted = c.body && "calendarID" in c.body ? c.body.calendarID : a.calendarID;
        const cal = (wanted === null ? t.calendarIDs : [Number(wanted)]).find((x: number) => open(t, localParts(at, ZONE).date, x, a.id).includes(at));
        if (!cal) return error(400, "not_available", "The time is not an available time slot.");
        Object.assign(a, appointmentFrom(t, at, cal, a), { id: a.id, dateCreated: a.dateCreated });
        nextId--;
        return answer(200, shown());
      }
    }
    return error(404, "not_found", "Not found");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Acuity Scheduling was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/api\/v1/, ""), query: Object.fromEntries(url.searchParams), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const basic = /^Basic (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!basic || !state.keys.has(Buffer.from(basic, "base64").toString())) return answer(401, { status_code: 401, message: "Unauthorized" });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // Acuity did the work, and its answer never arrived.
        handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return error(fault.status, "fault", "fault");
    }
    return handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Acuity sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Acuity, and its answer is lost. */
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

export const FIELDS = { user_id: USER, api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels", language: "nl" };

/** The adapter against a stand-in Acuity, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; acuity?: ReturnType<typeof fakeAcuity> } = {}) {
  const time = opts.time ?? clock();
  const acuity = opts.acuity ?? fakeAcuity({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createAcuity(e, { store, now: time.now, fetch: acuity.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, acuity, store, time, bizplug, stranger, connect, env: e };
}
