/**
 * A stand-in for NexHealth's Synchronizer API (v3.0.0), answering with the documented shapes (the OpenAPI block of each
 * reference page at https://docs.nexhealth.com/reference: authenticates, locations, appointment_types, providers,
 * available_slots, patients, appointments). It computes open times from the providers' working hours, the
 * appointment type's length and the appointments it holds, as NexHealth does in principle; it is not NexHealth. Like
 * the real one it wants `Nex-Api-Version` (404 without it, as the Errors page says), the raw key on /authenticates and
 * a bearer token that ends after an hour everywhere else, `subdomain` in the query, and an operatory where the location
 * maps by operatory. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, addDays, createCaller, localParts, zonedToUtc, type Env, type Kv } from "../../../kit/src/index.ts";
import { createNexHealth } from "../src/app.ts";
import { forgetTokens } from "../src/system.ts";

/** Thursday 2027-03-11, 10:00 in New York (UTC-5): the clocks go forward on Sunday the 14th. */
export const NOW = Date.parse("2027-03-11T15:00:00Z");
export const API = "https://nexhealth.info";
/** Not a real key: the stand-in's. */
export const KEY = "nexstandin0000000000000000000000";
export const BASE = "https://adapters.example";
export const ZONE = "America/New_York";
export const SUBDOMAIN = "bright-smiles";
export const LOCATION = 4512;
/** Monday 2027-03-15, 09:00 in New York, now on summer time (UTC-4). */
export const MONDAY_9 = "2027-03-15T13:00:00Z";

export const FIELDS = { api_key: KEY, subdomain: SUBDOMAIN, location_id: String(LOCATION), booking_url: "https://brightsmiles.example/book" };
/** A patient the practice already has. */
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 212 555 0100", timezone: "America/New_York", language: "en" };

export type Call = { method: string; path: string; query: URLSearchParams; version: string | null; agent: string | null; auth: string | null; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const hours = (id: number, provider: number, operatory: number, begin: string, end: string, types: number[]) => ({
  id, provider_id: provider, location_id: LOCATION, operatory_id: operatory, begin_time: begin, end_time: end, days: WEEKDAYS, specific_date: null, custom_recurrence: null, tz_offset: "-05:00", active: true, source: "manual",
  appointment_types: types.map((t) => ({ id: t, name: String(t), parent_type: "Location", parent_id: LOCATION, minutes: 0, bookable_online: true })),
});

export function fixtures() {
  return {
    location: {
      id: LOCATION, name: "Bright Smiles Dental", street_address: "120 Main St", street_address_2: "Suite 2", city: "Springfield", state: "NJ", zip_code: "07081", country_code: "US",
      latitude: 40.7, longitude: -74.3, phone_number: "9735550100", email: "desk@brightsmiles.example", tz: ZONE, insert_appt_client: true, map_by_operatory: true, set_availability_by_operatory: false, inactive: false,
      specialty: { id: 1, name: "Dentistry" },
    },
    types: [
      { id: 101, name: "Cleaning", parent_type: "Location", parent_id: LOCATION, minutes: 60, bookable_online: true },
      { id: 102, name: "New patient exam", parent_type: "Location", parent_id: LOCATION, minutes: 60, bookable_online: true },
      { id: 103, name: "Emergency visit", parent_type: "Location", parent_id: LOCATION, minutes: 30, bookable_online: false },
      { id: 104, name: "Whitening consultation", parent_type: "Location", parent_id: LOCATION, minutes: 30, bookable_online: true },
    ],
    providers: [
      {
        id: 501, email: "an@brightsmiles.example", first_name: "An", last_name: "Peeters", name: "An Peeters", display_name: "Dr. An Peeters", inactive: false, npi: null,
        locations: [{ id: LOCATION, name: "Bright Smiles Dental", tz: ZONE }], provider_requestables: [{ location_id: LOCATION }],
        availabilities: [hours(11, 501, 7, "09:00", "12:00", [101, 102, 104]), hours(12, 501, 7, "13:00", "17:00", [101, 102, 104])],
      },
      {
        id: 502, email: "lee@brightsmiles.example", first_name: "Jo", last_name: "Lee", name: "Jo Lee", display_name: "Jo Lee, RDH", inactive: false, npi: null,
        locations: [{ id: LOCATION, name: "Bright Smiles Dental", tz: ZONE }], provider_requestables: [{ location_id: LOCATION }],
        availabilities: [hours(13, 502, 8, "08:00", "12:00", [101])],
      },
    ],
    patients: [
      { id: 9001, email: "ana@example.com", first_name: "Ana", last_name: "Silva", name: "Ana Silva", inactive: false, bio: { phone_number: "2125550100", date_of_birth: "1990-12-10" } },
      { id: 9002, email: "conform-test@example.com", first_name: "BizPlug", last_name: "Conformance Test", name: "BizPlug Conformance Test", inactive: false, bio: { phone_number: "2125550101", date_of_birth: "1980-01-01" } },
      // Two family members on one email, both named the same as the guardian booking: the adapter cannot tell them apart.
      { id: 9003, email: "doe.family@example.com", first_name: "Sam", last_name: "Doe", name: "Sam Doe", inactive: false, bio: { phone_number: "2125550102", date_of_birth: "1975-05-05" } },
      { id: 9004, email: "doe.family@example.com", first_name: "Sam", last_name: "Doe", name: "Sam Doe", inactive: false, bio: { phone_number: "2125550102", date_of_birth: "2012-05-05" } },
    ],
  };
}

/** "2027-03-15T09:00:00.000-04:00": an instant as NexHealth writes a slot, in the practice's time zone. */
export function withOffset(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const local = `${p.date}T${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}:00`;
  const off = Math.round((Date.parse(`${local}Z`) - ms) / 60_000);
  const sign = off < 0 ? "-" : "+";
  return `${local}.000${sign}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`;
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const DAY: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeNexHealth(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, appointments: [] as any[], keys: new Set([KEY]), tokens: new Map<string, number>() }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let nextId = 70001;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ok = (data: unknown, status = 200, count: number | null = null) => answer(status, { code: true, description: null, error: [], data, count });
  const error = (status: number, message: string) => answer(status, { code: false, description: null, data: null, error: [message] });
  const type = (id: unknown) => f.types.find((t) => t.id === Number(id));
  const provider = (id: unknown) => f.providers.find((p) => p.id === Number(id));
  const busy = (pid: number, start: number, end: number) => state.appointments.some((a) => !a.cancelled && a.provider_id === pid && Date.parse(a.start_time) < end && Date.parse(a.end_time) > start);

  /** Open starts of one provider for a type over the practice's local days, as { start, end, operatory }. */
  function open(pid: number, typeId: number, first: string, days: number) {
    const p = provider(pid)!;
    const length = type(typeId)!.minutes;
    const out: { start: number; end: number; operatory: number }[] = [];
    for (let i = 0; i < days; i++) {
      const day = addDays(first, i);
      const weekday = DAY[localParts(zonedToUtc(day, 720, ZONE), ZONE).day];
      for (const a of p.availabilities.filter((x) => x.active && x.days.includes(weekday) && x.appointment_types.some((t) => t.id === typeId))) {
        for (let m = minutes(a.begin_time); m + length <= minutes(a.end_time); m += length) {
          const at = zonedToUtc(day, m, ZONE);
          if (localParts(at, ZONE).minutes !== m || at <= now() || busy(pid, at, at + length * 60_000)) continue;
          out.push({ start: at, end: at + length * 60_000, operatory: a.operatory_id });
        }
      }
    }
    return out.sort((x, y) => x.start - y.start);
  }

  const shownAppt = (a: any) => ({ ...a }); // eslint-disable-line @typescript-eslint/no-explicit-any

  async function handle(c: Call): Promise<Response> {
    const q = c.query;
    if (c.method === "POST" && c.path === "/authenticates") {
      if (!c.auth || !state.keys.has(c.auth)) return error(401, "Invalid Credentials");
      const token = randomBytes(24).toString("base64url");
      state.tokens.set(token, now() + 3600_000);
      return ok({ token }, 200);
    }
    const bearer = /^Bearer (.+)$/.exec(c.auth ?? "")?.[1];
    if (!bearer || (state.tokens.get(bearer) ?? 0) <= now()) return error(401, "You don't have access to perform this action.");
    if (c.method === "GET" && c.path === `/locations/${LOCATION}`) return ok(f.location);
    if (c.method === "GET" && /^\/locations\/\d+$/.test(c.path)) return error(404, "Location not found");
    // Every other call names the practice.
    if (q.get("subdomain") !== SUBDOMAIN) return error(403, "You don't have access to perform this action.");
    const lid = q.get("location_id");
    if (lid !== null && Number(lid) !== LOCATION) return error(403, "You don't have access to perform this action.");
    if (c.method === "GET" && c.path === "/appointment_types") return ok(f.types, 200, f.types.length);
    if (c.method === "GET" && c.path === "/providers") {
      const list = f.providers.filter((p) => q.get("requestable") !== "true" || p.provider_requestables.some((r) => r.location_id === Number(lid)));
      return answer(200, { code: true, description: null, error: [], data: list, page_info: { has_previous_page: false, has_next_page: false, start_cursor: null, end_cursor: null } });
    }
    if (c.method === "GET" && c.path === "/available_slots") {
      const t = type(q.get("appointment_type_id"));
      const pids = q.getAll("pids[]").map(Number);
      if (!q.get("start_date") || !/^\d{4}-\d{2}-\d{2}$/.test(q.get("start_date")!) || !q.get("days") || !q.getAll("lids[]").length) return error(400, "start_date, days and lids are required");
      if (!t && !pids.length) return error(400, "At least one of pids or appointment_type_id must be provided");
      if (!q.getAll("lids[]").map(Number).includes(LOCATION)) return answer(200, { code: true, error: [], data: [], count: 0 });
      const who = (pids.length ? pids : f.providers.map((p) => p.id)).filter((id) => provider(id));
      const data = who.map((pid) => {
        const slots = t ? open(pid, t.id, q.get("start_date")!, Number(q.get("days"))) : [];
        return { lid: LOCATION, pid, slots: slots.map((s) => ({ time: withOffset(s.start, ZONE), end_time: withOffset(s.end, ZONE), operatory_id: s.operatory, provider_id: pid })), next_available_date: null };
      });
      return answer(200, { code: true, description: null, error: [], data, count: data.length });
    }
    if (c.method === "GET" && c.path === "/patients") {
      if (!lid) return error(400, "location_id is missing");
      const email = q.get("email")?.toLowerCase();
      const phone = q.get("phone_number");
      const list = f.patients.filter((p) => (email && p.email.toLowerCase() === email) || (phone && p.bio.phone_number === phone.replace(/\D/g, "")));
      return answer(200, { code: true, description: null, error: [], data: list, page_info: { has_previous_page: false, has_next_page: false } });
    }
    if (c.method === "POST" && c.path === "/appointments") {
      if (!lid) return error(400, "location_id is missing");
      const a = c.body?.appt;
      if (!a || !a.patient_id || !a.provider_id || !a.start_time) return error(400, "appt[patient_id], appt[provider_id] and appt[start_time] are required");
      if (!f.patients.some((p) => p.id === a.patient_id)) return error(400, `Patient with id ${a.patient_id} not found`);
      if (f.location.map_by_operatory && !a.operatory_id) return error(400, "operatory_id is required for this location");
      if (a.note !== undefined && String(a.note).length > 128) return error(400, "note is too long (maximum is 128 characters)");
      const t = type(a.appointment_type_id);
      const start = Date.parse(a.start_time);
      const end = a.end_time ? Date.parse(a.end_time) : start + (t?.minutes ?? 15) * 60_000;
      const day = localParts(start, ZONE).date;
      const fits = t && open(a.provider_id, t.id, day, 1).some((s) => s.start === start && s.end === end && s.operatory === a.operatory_id);
      if (!fits) return error(400, "Unfortunately this time is no longer available, please go back and choose another time.");
      const at = new Date(now()).toISOString();
      const made = {
        id: nextId++, patient_id: a.patient_id, provider_id: a.provider_id, provider_name: provider(a.provider_id)!.name, start_time: new Date(start).toISOString(), end_time: new Date(end).toISOString(),
        confirmed: false, patient_missed: false, created_at: at, updated_at: at, note: a.note ?? null, unavailable: false, cancelled: false, timezone: ZONE, institution_id: 1, appointment_type_id: t!.id,
        checkin_at: null, location_id: LOCATION, foreign_id: null, foreign_id_type: "msg-dentrix", misc: { is_booked_on_nexhealth: true }, last_sync_time: null, patient_confirmed: false,
        is_guardian: false, cancelled_at: null, is_new_clients_patient: false, confirmed_at: null, sooner_if_possible: false, operatory_id: a.operatory_id, checked_out: false, checked_out_at: null,
        referrer: a.referrer ?? null, is_past_patient: true, timezone_offset: "-04:00",
      };
      state.appointments.push(made);
      return ok({ appt: shownAppt(made), stripe_client_secret: null }, 201);
    }
    if (c.method === "GET" && c.path === "/appointments") {
      if (!q.get("start") || !q.get("end")) return error(400, "start and end are required");
      const from = Date.parse(q.get("start")!);
      const to = Date.parse(q.get("end")!);
      const patients = q.getAll("patient_ids[]").map(Number);
      const rows = state.appointments.filter((a) => Date.parse(a.start_time) >= from && Date.parse(a.start_time) <= to && (!patients.length || patients.includes(a.patient_id)));
      return answer(200, { code: true, description: null, error: [], data: rows.map(shownAppt), page_info: { has_previous_page: false, has_next_page: false } });
    }
    const one = /^\/appointments\/(\d+)$/.exec(c.path);
    if (one) {
      const a = state.appointments.find((x) => x.id === Number(one[1]));
      if (!a) return error(404, "Appointment not found");
      if (c.method === "GET") return ok(shownAppt(a));
      if (c.method === "PATCH") {
        const change = c.body?.appt ?? {};
        if (c.body?.subdomain || c.body?.location_id) return error(403, "You don't have access to perform this action.");
        if (a.cancelled) return error(400, "A cancelled appointment cannot be updated");
        if (Object.keys(change).some((k) => k !== "cancelled") || change.cancelled !== true) return error(400, "Cannot update appointment because it is not synced with the PMS and/or a live client");
        Object.assign(a, { cancelled: true, cancelled_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString() });
        return ok({ appt: shownAppt(a) });
      }
    }
    return error(404, "Not found");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== API) throw new TypeError(`The stand-in for NexHealth was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname, query: url.searchParams, version: init.headers["nex-api-version"] ?? null, agent: init.headers["user-agent"] ?? null, auth: init.headers.authorization ?? null, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    // Cloudflare in front of NexHealth refuses a client's default name; the version header is required everywhere.
    if (!call.agent || /^(node|undici|python)/i.test(call.agent)) return error(403, "Error code: 1010");
    if (call.version !== "v3.0.0") return error(404, "Not found");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // NexHealth did the work, and its answer never arrived.
        await handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return error(fault.status, "fault");
    }
    return handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before NexHealth sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by NexHealth, and its answer is lost. */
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

/** The adapter against a stand-in NexHealth, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; nex?: ReturnType<typeof fakeNexHealth> } = {}) {
  forgetTokens();
  const time = opts.time ?? clock();
  const nex = opts.nex ?? fakeNexHealth({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createNexHealth(e, { store, now: time.now, fetch: nex.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, nex, store, time, bizplug, stranger, connect, env: e };
}
