/**
 * A stand-in for Mindbody's Public API v6, answering with the documented shapes (the models and endpoints of
 * Mindbody's official SDKs, github.com/mindbody/Mindbody-API-SDKs, PublicAPI): usertoken/issue, site/sites,
 * site/locations, site/sessiontypes, staff/staff, appointment/activesessiontimes, appointment/bookableitems,
 * appointment/staffappointments, appointment/addappointment, appointment/updateappointment, client/clients and
 * client/addclient. Date-times are the site's local time without an offset, as Mindbody writes them. It computes
 * availabilities from weekly staff schedules and the appointments it holds, as Mindbody does in principle; it is not
 * Mindbody. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { addDays, createCaller, localParts, MemoryKv, zonedToUtc, type Env, type Kv } from "../../../kit/src/index.ts";
import { createMindbody } from "../src/app.ts";

/** Thursday 2027-03-11, 09:00 in Los Angeles (UTC-8): the clocks go forward on Sunday the 14th. */
export const NOW = Date.parse("2027-03-11T17:00:00Z");
export const API = "https://api.mindbodyonline.com/public/v6";
/** Not real: the stand-in's developer API key and staff login. */
export const API_KEY = "standin0000000000000000000000000";
export const SITE = "-99";
export const USERNAME = "frontdesk";
export const PASSWORD = "stand-in-password";
export const BASE = "https://adapters.example";
export const ZONE = "America/Los_Angeles";

export type Call = { method: string; path: string; query: Record<string, string>; headers: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const sessionType = (Id: number, Name: string, Type: string, DefaultTimeLength: number, extra: Record<string, unknown> = {}) => ({
  Type, DefaultTimeLength, StaffTimeLength: null, Id, Name, OnlineDescription: "", NumDeducted: 1, ProgramId: 21, Category: "Spa services", CategoryId: 4, Subcategory: null, SubcategoryId: null, AvailableForAddOn: false, ...extra,
});
const staffMember = (Id: number, FirstName: string, LastName: string, extra: Record<string, unknown> = {}) => ({
  Id, FirstName, LastName, Name: `${FirstName} ${LastName}`, DisplayName: null, Email: `${FirstName.toLowerCase()}@lotus.example`, MobilePhone: "+1 805 555 0199", Bio: "<p>Licensed.</p>", AppointmentInstructor: true, ClassTeacher: false, IsMale: false, SortOrder: 0, ImageUrl: null, ...extra,
});

export function fixtures() {
  const location = { Id: 1, Name: "Downtown", Address: "100 Main St", Address2: "Suite 2", City: "San Luis Obispo", StateProvCode: "CA", PostalCode: "93401", Phone: "+1 805 555 0100", SiteID: -99, HasClasses: true, Latitude: 35.28, Longitude: -120.66 };
  return {
    site: { Id: -99, Name: "Lotus Med Spa", Description: "", ContactEmail: "desk@lotus.example", TimeZone: "Pacific Standard Time", CountryCode: "US", CurrencyIsoCode: "USD", TaxInclusivePrices: false, PricingLevel: "Accelerate" },
    locations: [location],
    sessionTypes: [
      { ...sessionType(101, "Signature facial", "Appointment", 60, { OnlineDescription: "<p>Cleanse, <b>exfoliate</b> and mask.</p>", Category: "Facials" }), online: true },
      { ...sessionType(102, "Botox consultation", "Appointment", 30, { Category: "Injectables" }), online: true },
      { ...sessionType(103, "Deep tissue massage", "Appointment", 90, { Category: "Massage" }), online: true },
      { ...sessionType(104, "Laser hair removal", "Appointment", 45), online: false },
      { ...sessionType(201, "Vinyasa flow", "Class", 60), online: true },
    ],
    staff: [staffMember(11, "Maya", "Chen", { DisplayName: "Maya" }), staffMember(12, "Jordan", "Lee"), staffMember(13, "Sam", "Rivera", { AppointmentInstructor: false, ClassTeacher: true })],
    /** Weekly hours per staff member, local, and what they give. */
    schedules: [
      { staff: 11, days: ["mon", "tue", "wed", "thu", "fri"], from: "09:00", to: "17:00", types: [101, 102] },
      { staff: 12, days: ["tue", "wed", "thu", "fri", "sat", "sun"], from: "10:00", to: "18:00", types: [101, 103] },
    ],
    /** Jordan Lee's name is masked for clients on the massage schedule. */
    masked: [{ staff: 12, type: 103 }],
    /** Every half hour: what ActiveSessionTimes answers. */
    startTimes: Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}:00`),
    clients: [{ Id: "100000001", UniqueId: 5001, FirstName: "Ana", LastName: "Silva", Email: "ana@example.com", MobilePhone: "+1 805 555 0123", Status: "Active", Active: true }],
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const pad = (n: number) => String(n).padStart(2, "0");

/** An instant as the site's local date-time without an offset: how Mindbody writes one. */
export function local(ms: number, timeZone = ZONE): string {
  const p = localParts(ms, timeZone);
  return `${p.date}T${pad(Math.floor(p.minutes / 60))}:${pad(p.minutes % 60)}:${pad(p.seconds)}`;
}
const readLocal = (s: string) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(s);
  return m ? zonedToUtc(m[1], Number(m[2]) * 60 + Number(m[3]), ZONE) : NaN;
};

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeMindbody(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, appointments: [] as any[], tokens: new Map<string, number>(), apiKeys: new Set([API_KEY]), password: PASSWORD, sitesActivated: new Set([SITE]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let nextAppointment = 3000;
  let nextClient = 100000100;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, Code: string, Message: string) => answer(status, { Error: { Message, Code } });
  const page = (n: number, q: Record<string, string>) => ({ RequestedLimit: Number(q["request.limit"] ?? 100), RequestedOffset: Number(q["request.offset"] ?? 0), PageSize: n, TotalResults: n });
  const type = (id: unknown) => state.sessionTypes.find((t) => t.Id === Number(id));
  const staff = (id: unknown) => state.staff.find((s) => s.Id === Number(id));
  const publicType = ({ online: _o, ...t }: (typeof f.sessionTypes)[number]) => t; // eslint-disable-line @typescript-eslint/no-unused-vars
  const holding = (a: any, except?: number) => a.Id !== except && a.Status !== "Cancelled" && a.Status !== "LateCancelled"; // eslint-disable-line @typescript-eslint/no-explicit-any

  /** The free windows of one staff member for one session type on one local day: the schedule minus appointments. */
  function windows(s: (typeof f.schedules)[number], day: string, except?: number): [number, number][] {
    const weekday = localParts(zonedToUtc(day, 720, ZONE), ZONE).day;
    if (!s.days.includes(weekday)) return [];
    let free: [number, number][] = [[zonedToUtc(day, minutes(s.from), ZONE), zonedToUtc(day, minutes(s.to), ZONE)]];
    for (const a of state.appointments.filter((x) => x.StaffId === s.staff && holding(x, except))) {
      const as = readLocal(a.StartDateTime);
      const ae = readLocal(a.EndDateTime);
      free = free.flatMap(([ws, we]): [number, number][] => (ae <= ws || as >= we ? [[ws, we]] : [...(as > ws ? [[ws, as] as [number, number]] : []), ...(ae < we ? [[ae, we] as [number, number]] : [])]));
    }
    return free;
  }

  function availabilities(typeId: number, from: number, to: number, staffIds: string[], except?: number) {
    const t = type(typeId)!;
    const out = [];
    let id = 1;
    for (let day = addDays(localParts(from, ZONE).date, 0); day <= localParts(to, ZONE).date; day = addDays(day, 1)) {
      for (const s of state.schedules.filter((x) => x.types.includes(typeId) && (!staffIds.length || staffIds.includes(String(x.staff))))) {
        for (const [ws, we] of windows(s, day, except)) {
          const start = Math.max(ws, from);
          const end = Math.min(we, to + 1000);
          if (end - start < t.DefaultTimeLength * 60_000) continue;
          const m = staff(s.staff)!;
          out.push({
            Id: id++,
            Staff: { Id: m.Id, Name: m.Name, FirstName: m.FirstName, LastName: m.LastName, DisplayName: m.DisplayName },
            SessionType: publicType(t),
            Programs: [{ Id: 21, Name: "Spa", ScheduleType: "Appointment", CancelOffset: 24 }],
            StartDateTime: local(start),
            EndDateTime: local(end),
            BookableEndDateTime: local(end - t.DefaultTimeLength * 60_000),
            Location: state.locations[0],
            PrepTime: 0,
            FinishTime: 0,
            IsMasked: state.masked.some((x) => x.staff === s.staff && x.type === typeId),
            ShowPublic: true,
            ResourceAvailabilities: [],
          });
        }
      }
    }
    return out;
  }
  const isFree = (staffId: number, typeId: number, start: number, end: number, except?: number) => {
    const s = state.schedules.find((x) => x.staff === staffId && x.types.includes(typeId));
    return !!s && windows(s, localParts(start, ZONE).date, except).some(([ws, we]) => ws <= start && end <= we);
  };

  function handle(c: Call): Response {
    const q = c.query;
    const b = c.body ?? {};
    if (c.method === "POST" && c.path === "/usertoken/issue") {
      if (b.Username !== USERNAME || b.Password !== state.password) return error(401, "InvalidCredentials", "Invalid username or password.");
      const token = randomBytes(16).toString("hex");
      state.tokens.set(token, now() + 7 * 86_400_000);
      return answer(200, { TokenType: "Bearer", AccessToken: token, Expires: new Date(now() + 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, ""), User: { Id: 1, FirstName: "Front", LastName: "Desk", Type: "Staff" } });
    }
    const token = /^Bearer (.+)$/.exec(c.headers.Authorization ?? "")?.[1];
    if (!token || !(state.tokens.get(token)! > now())) return error(401, "InvalidUserToken", "Authorization token is invalid or expired.");
    if (c.method === "GET" && c.path === "/site/sites") return answer(200, { PaginationResponse: page(1, q), Sites: [state.site] });
    if (c.method === "GET" && c.path === "/site/locations") return answer(200, { PaginationResponse: page(state.locations.length, q), Locations: state.locations });
    if (c.method === "GET" && c.path === "/site/sessiontypes") {
      const list = state.sessionTypes.filter((t) => q["request.onlineOnly"] !== "true" || t.online).map(publicType);
      return answer(200, { PaginationResponse: page(list.length, q), SessionTypes: list });
    }
    if (c.method === "GET" && c.path === "/staff/staff") {
      const list = state.staff.filter((s) => q["request.filters"] !== "AppointmentInstructor" || s.AppointmentInstructor);
      return answer(200, { PaginationResponse: page(list.length, q), StaffMembers: list });
    }
    if (c.method === "GET" && c.path === "/appointment/activesessiontimes") {
      if (!q["request.sessionTypeIds"] && !q["request.scheduleType"]) return error(400, "MissingRequiredFields", "Either SessionTypeIds or ScheduleType must be provided.");
      return answer(200, { PaginationResponse: page(state.startTimes.length, q), ActiveSessionTimes: state.startTimes });
    }
    if (c.method === "GET" && c.path === "/appointment/bookableitems") {
      const t = type(q["request.sessionTypeIds"]);
      if (!t) return error(400, "InvalidParameter", "SessionTypeIds is required.");
      const from = readLocal(q["request.startDate"] ?? "");
      const to = readLocal(q["request.endDate"] ?? "");
      const list = availabilities(t.Id, from, Number.isNaN(to) ? from + 86_399_000 : to, q["request.staffIds"] ? [q["request.staffIds"]] : [], q["request.appointmentId"] ? Number(q["request.appointmentId"]) : undefined);
      const offset = Number(q["request.offset"] ?? 0);
      const limit = Number(q["request.limit"] ?? 100);
      return answer(200, { PaginationResponse: { ...page(list.length, q), PageSize: Math.min(limit, Math.max(0, list.length - offset)) }, Availabilities: list.slice(offset, offset + limit) });
    }
    if (c.method === "GET" && c.path === "/appointment/staffappointments") {
      const from = readLocal(q["request.startDate"] ?? local(now()).slice(0, 10) + "T00:00:00");
      const to = q["request.endDate"] ? readLocal(q["request.endDate"]) + 1000 : from + 86_400_000;
      const ids = q["request.appointmentIds"] ? q["request.appointmentIds"].split(",") : null;
      const list = state.appointments.filter((a) => (!ids || ids.includes(String(a.Id))) && (!q["request.clientId"] || a.ClientId === q["request.clientId"]) && readLocal(a.StartDateTime) >= from && readLocal(a.StartDateTime) < to);
      return answer(200, { PaginationResponse: page(list.length, q), Appointments: list });
    }
    if (c.method === "GET" && c.path === "/client/clients") {
      const text = (q["request.searchText"] ?? "").toLowerCase();
      const list = state.clients.filter((x) => !text || [x.Email, x.FirstName, x.LastName].some((v) => String(v).toLowerCase().includes(text)));
      return answer(200, { PaginationResponse: page(list.length, q), Clients: list });
    }
    if (c.method === "POST" && c.path === "/client/addclient") {
      if (!b.FirstName || !b.LastName) return error(400, "MissingRequiredFields", "FirstName and LastName are required.");
      const made = { Id: String(nextClient), UniqueId: nextClient++, FirstName: b.FirstName, LastName: b.LastName, Email: b.Email ?? null, MobilePhone: b.MobilePhone ?? null, Status: "Non-Member", Active: true };
      state.clients.push(made);
      return answer(200, { Client: made });
    }
    if (c.method === "POST" && c.path === "/appointment/addappointment") {
      for (const k of ["ClientId", "LocationId", "SessionTypeId", "StaffId", "StartDateTime"]) if (b[k] === undefined) return error(400, "MissingRequiredFields", `${k} is required.`);
      if (/(Z|[+-]\d{2}:\d{2})$/.test(b.StartDateTime)) return error(400, "InvalidParameter", "StartDateTime is the site's local time (stand-in).");
      const t = type(b.SessionTypeId);
      if (!t || t.Type !== "Appointment") return error(400, "InvalidSessionType", "Session type not found.");
      if (!state.clients.some((x) => x.Id === b.ClientId)) return error(400, "InvalidClientId", "Client not found.");
      const start = readLocal(b.StartDateTime);
      const end = b.EndDateTime ? readLocal(b.EndDateTime) : start + t.DefaultTimeLength * 60_000;
      if (!isFree(b.StaffId, t.Id, start, end)) return error(400, "StaffUnavailable", "The staff member is not available at this time.");
      const made = { GenderPreference: "None", Duration: (end - start) / 60_000, ProviderId: null, Id: nextAppointment++, Status: b.IsRequest ? "Requested" : "Booked", StartDateTime: local(start), EndDateTime: local(end), Notes: b.Notes ?? null, PartnerExternalId: b.PartnerExternalId ?? null, StaffRequested: !!b.StaffRequested, ProgramId: 21, SessionTypeId: t.Id, LocationId: b.LocationId, StaffId: b.StaffId, ClientId: b.ClientId, FirstAppointment: false, IsWaitlist: false, WaitlistEntryId: null, ClientServiceId: null, Resources: [], AddOns: [], OnlineDescription: null };
      state.appointments.push(made);
      return answer(200, { Appointment: made });
    }
    if (c.method === "POST" && c.path === "/appointment/updateappointment") {
      const a = state.appointments.find((x) => x.Id === b.AppointmentId);
      if (!a) return error(400, "InvalidAppointmentId", "Appointment not found.");
      if (b.Execute === "cancel") {
        if (a.Status === "Cancelled") return error(400, "AppointmentAlreadyCancelled", "Already cancelled.");
        a.Status = "Cancelled";
        return answer(200, { Appointment: a });
      }
      if (b.StartDateTime) {
        const start = readLocal(b.StartDateTime);
        const end = b.EndDateTime ? readLocal(b.EndDateTime) : start + a.Duration * 60_000;
        const staffId = b.StaffId ?? a.StaffId;
        if (!isFree(staffId, b.SessionTypeId ?? a.SessionTypeId, start, end, a.Id)) return error(400, "StaffUnavailable", "The staff member is not available at this time.");
        Object.assign(a, { StartDateTime: local(start), EndDateTime: local(end), StaffId: staffId, Duration: (end - start) / 60_000 });
      }
      return answer(200, { Appointment: a });
    }
    return error(404, "NotFound", "Not found");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Mindbody was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/public\/v6/, ""), query: Object.fromEntries(url.searchParams), headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (!state.apiKeys.has(init.headers["Api-Key"] ?? "")) return error(401, "DeniedAccess", "Invalid API key.");
    if (!state.sitesActivated.has(init.headers.SiteId ?? "")) return error(403, "DeniedAccess", "The site has not activated this integration.");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return error(fault.status, "Fault", "fault");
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
    MINDBODY_API_KEY: API_KEY,
    ...over,
  };
}

export const FIELDS = { site_id: SITE, username: USERNAME, password: PASSWORD };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 805 555 0123", timezone: ZONE, language: "en" };

/** The adapter against a stand-in Mindbody, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; mb?: ReturnType<typeof fakeMindbody> } = {}) {
  const time = opts.time ?? clock();
  const mb = opts.mb ?? fakeMindbody({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createMindbody(e, { store, now: time.now, fetch: mb.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, mb, store, time, bizplug, stranger, connect, env: e };
}
