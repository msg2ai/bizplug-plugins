/**
 * A stand-in for Zenoti's API v1, answering with the documented shapes (the OpenAPI block and examples of each
 * reference page at https://docs.zenoti.com: list all centers, list all services of a center, list all therapists of
 * a center, create a service booking, retrieve available slots, reserve a slot, confirm a service booking, retrieve
 * an appointment, list appointments of a center, cancel a service booking, search for and create a guest). It computes
 * open times from the center's working hours, the service's duration, its therapists and the appointments it holds,
 * as Zenoti does in principle; it is not Zenoti. Nothing here reaches the network.
 *
 * Where the documentation leaves a behaviour open, the stand-in does what this adapter assumes (README: To verify):
 * a booking request without a guest gives slots (the July 2026 change), a reserve needs a guest, a reschedule keeps
 * the appointment's id, and an appointment's `status` is -1 once cancelled.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createCaller, localParts, MemoryKv, zonedToUtc, addDays, type Env, type Kv } from "../../../kit/src/index.ts";
import { createZenoti } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Amsterdam (UTC+1): the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const API = "https://api.zenoti.com";
/** Not a real key: the stand-in's. */
export const KEY = "5f1e0c2a9b8d4e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f";
export const BASE = "https://adapters.example";
export const ZONE = "Europe/Berlin";

export const CENTER = "6a1f3c2e-8b7d-4e5f-9a0b-1c2d3e4f5a6b";
export const OTHER_CENTER = "0b9e8d7c-6f5e-4d3c-2b1a-0f9e8d7c6b5a";
export const FACIAL = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
export const CONSULT = "3f2504e0-4f89-41d3-9a0c-0305e82c3302";
export const LASER = "3f2504e0-4f89-41d3-9a0c-0305e82c3303";
export const EYE_MASK = "3f2504e0-4f89-41d3-9a0c-0305e82c3304";
export const TRAINING = "3f2504e0-4f89-41d3-9a0c-0305e82c3305";
export const ANNA = "af14d51c-556a-419a-a6d7-eb7df7369041";
export const BRAM = "955d352f-b8f1-4737-82ad-bd2af7129236";
export const NOT_ONLINE = "1afd493a-4aad-48a3-8f94-9fdea88691ac";

export type Call = { method: string; path: string; query: Record<string, string>; auth: string | null; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const hours = (open: string, close: string, days: string[]) => days.map((d) => ({ day_of_week: d, start_time: open, end_time: close, offline_start_time: open, offline_end_time: close, off_peak_start_time: "1000", off_peak_end_time: "1700", is_closed: false }));
const center = (id: string, code: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, code, name, display_name: "", description: "", online_booking_start_date: "2021-05-03T00:00:00", enable_parallel_services_at_center: true,
  country: { id: 152, code: "NL", name: "Netherlands", phone_code: 31, nationality: "Dutch" },
  state: { id: 3001, code: "NL07", name: "Noord-Holland", short_name: "NH" },
  location: { lattitude: 52.36, latitude: 52.36, longitude: 4.88, time_zone: { id: 4, name: "(UTC+01:00) Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna", standard_name: "W. Europe Standard Time", symbol: "W. Europe Standard Time" } },
  currency: { id: 44, name: "Euro", code: "EUR", symbol: "20AC" },
  address_info: { address_1: "Herengracht 100", address_2: "", city: "Amsterdam", zip_code: "1015 BS" },
  settings: null,
  contact_info: { phone_1: "+31 20 123 4567", phone_2: null, email: "desk@lumen.example" },
  working_hours: [...hours("900", "1800", ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]), ...hours("1000", "1600", ["Saturday"]), { day_of_week: "Sunday", start_time: "0", end_time: "0", is_closed: true }],
  additional_info: { can_book: true, cancellation_fee_duration: 24 },
  culture_code_at_center: "nl-NL", is_fbe_enabled: false, is_hc_call_center: false,
  ...extra,
});
const service = (id: string, name: string, duration: number, price: number, extra: Record<string, unknown> = {}) => ({
  id, code: `SRV${id.slice(-3)}`, name, description: "", duration, recovery_time: 0,
  price_info: { currency_id: 44, sale_price: price, tax_id: "b1959442-f276-4aa8-a59f-412debff68cf", ssg: 0.0, include_tax: true, demand_group_id: "" },
  additional_info: null,
  catalog_info: { show_in_catalog: true, can_book: true, show_price: true, display_name: "", display_price: "", display_order: "", video_url: "" },
  variants_info: { is_variant: false, has_variant: false },
  add_ons_info: { is_add_on: false, has_add_ons: false, add_ons_list: null },
  image_paths: null,
  ...extra,
});
const therapist = (id: string, first: string, last: string, online: boolean, display: string) => ({
  id, code: "", personal_info: { first_name: first, last_name: last, name: first, display_name: `${first} ${last}`, nick_name: "", gender: 1 },
  job_info: { id: "6a81e0f9-f395-48ae-a057-50340cc6aab8", name: "Aesthetician" }, catalog_info: { is_catalog_enabled: online, display_name: display },
});

export function fixtures() {
  return {
    centers: [center(CENTER, "AMS01", "Lumen Med Spa Amsterdam")],
    services: [
      service(FACIAL, "Signature facial", 60, 95, { description: "Cleanse, <b>peel</b> and mask." }),
      service(CONSULT, "Injectables consultation", 30, 50, { price_info: { currency_id: 44, sale_price: 50, tax_id: "", ssg: 0, include_tax: false, demand_group_id: "" } }),
      service(LASER, "Laser hair removal", 45, 120, { catalog_info: { show_in_catalog: true, can_book: false, show_price: true, display_name: "" } }),
      service(EYE_MASK, "Eye mask", 15, 20, { add_ons_info: { is_add_on: true, has_add_ons: false, add_ons_list: null } }),
      service(TRAINING, "Staff training", 60, 0, { catalog_info: { show_in_catalog: false, can_book: false, show_price: false, display_name: "" } }),
    ],
    therapists: [therapist(ANNA, "Anna", "de Vries", true, "Anna"), therapist(BRAM, "Bram", "Jansen", true, "Bram"), therapist(NOT_ONLINE, "Chris", "Bakker", false, "")],
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const DAYS: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const minutesOf = (hhmm: string) => Math.floor(Number(hhmm) / 100) * 60 + (Number(hhmm) % 100);
const local = (ms: number) => {
  const p = localParts(ms, ZONE);
  return `${p.date}T${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}:00`;
};
const utcText = (ms: number) => new Date(ms).toISOString().slice(0, 19);
/** A Zenoti local date-time ("2027-03-29T09:00:00") in the center's zone as an instant. */
const fromLocal = (v: string) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(v);
  return m ? zonedToUtc(m[1], Number(m[2]) * 60 + Number(m[3]), ZONE) : NaN;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeZenoti(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, bookings: new Map<string, any>(), appointments: [] as any[], guests: [] as any[], keys: new Set([KEY]) };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const refuse = (status: number, code: number, message: string) => answer(status, { error: { code, message } });
  const svc = (id: unknown) => state.services.find((s) => s.id.toLowerCase() === String(id).toLowerCase());
  const staffOnline = () => state.therapists.filter((t) => t.catalog_info.is_catalog_enabled).map((t) => t.id);
  const busy = (therapistId: string, start: number, end: number, except?: string) =>
    state.appointments.some((a) => a.appointment_id !== except && a.status !== -1 && a.therapist_id === therapistId && a.start < end && a.end > start) ||
    [...state.bookings.values()].some((b) => b.hold && b.hold.until > now() && b.hold.therapist === therapistId && b.hold.start < end && b.hold.end > start);

  /** A therapist free for the whole time, the one asked for or any online one; null when none is. */
  function freeTherapist(s: any, start: number, wanted?: string, except?: string): string | null {
    const end = start + s.duration * 60_000;
    const p = localParts(start, ZONE);
    const day = DAYS[p.day];
    const w = state.centers[0].working_hours.find((h: any) => h.day_of_week === day && !h.is_closed);
    if (!w || p.minutes < minutesOf(w.start_time) || p.minutes + s.duration > minutesOf(w.end_time)) return null;
    if (start < now()) return null;
    for (const t of wanted ? [wanted] : staffOnline()) if (staffOnline().includes(t) && !busy(t, start, end, except)) return t;
    return null;
  }

  function slotsFor(b: any) {
    const item = b.guests[0].items[0];
    const s = svc(item.item.id)!;
    const except = item.invoice_item_id ? state.appointments.find((a) => a.invoice_item_id === item.invoice_item_id)?.appointment_id : undefined;
    const out: any[] = [];
    for (let m = 0; m < 24 * 60; m += 30) {
      const at = zonedToUtc(b.date, m, ZONE);
      if (localParts(at, ZONE).minutes !== m) continue;
      if (freeTherapist(s, at, item.therapist?.id, except)) out.push({ Time: local(at), Warnings: null, Priority: 0, Available: true, SalePrice: null });
    }
    return out;
  }

  const appointmentOut = (a: any) => {
    const s = svc(a.service_id)!;
    const t = state.therapists.find((x) => x.id === a.therapist_id)!;
    const g = state.guests.find((x) => x.id === a.guest_id)!;
    return {
      appointment_id: a.appointment_id, appointment_segment_id: null, appointment_group_id: a.group_id, invoice_id: a.invoice_id,
      service: { id: s.id, name: s.name, is_addon: false, has_addons: false, parent_appointment_id: null, business_unit: { guid: "9af1b5a3-d907-4f4a-b410-5e1316f3d5c4", name: "Default", id: 237 }, category: { id: "517ff077-1210-4f17-ad9a-c386e2c701aa", name: "Facials" }, sub_category: null, override_product_consumption: false, override_default_product_consumption: false },
      start_time: local(a.start), start_time_utc: utcText(a.start), end_time: local(a.end), end_time_utc: utcText(a.end),
      status: a.status, source: 0, progress: 0, locked: false, invoice_locked: false, has_active_membership_for_auto_pay: false,
      guest: { id: g.id, first_name: g.personal_info.first_name, last_name: g.personal_info.last_name, gender: 0, mobile: { country_id: 0, number: null, display_number: "" }, email: g.personal_info.email, indicator: "", lp_tier_info: "", GuestIndicatorValue: null },
      therapist: { id: t.id, first_name: t.personal_info.first_name, last_name: t.personal_info.last_name, nick_name: null, display_name: null, email: "", gender: 1, vanity_image_url: "" },
      room: null, equipment: null, service_custom_data_indicator: "", notes: null, price: null, actual_start_time: null, actual_completed_time: null, checkin_time: null,
      therapist_preference_type: 0, form_id: null, blockout: null, creation_date: local(a.created), creation_date_utc: utcText(a.created), created_by_id: null, closed_by_id: null,
      show_in_calender: 1, available_therapists: null, available_rooms: null, available_times: null, selected_therapist_id: null, selected_room_id: null, selected_time: "0001-01-01T00:00:00", requested_alternative: 0, group_invoice_id: null, error: null,
    };
  };

  async function handle(c: Call): Promise<Response> {
    const q = c.query;
    const p = c.path;
    if (c.method === "GET" && p === "/v1/centers") {
      const page = Number(q.Page ?? 1), size = Number(q.Size ?? 10);
      const all = state.centers.map((x) => (q.expand === "working_hours" ? x : { ...x, working_hours: null }));
      return answer(200, { centers: all.slice((page - 1) * size, page * size), page_info: { total: all.length, page, size } });
    }
    let m = /^\/v1\/Centers\/([^/]+)\/services$/.exec(p);
    if (c.method === "GET" && m) {
      if (m[1] !== CENTER) return refuse(400, 502, "Invalid center_id.");
      const page = Number(q.page ?? 1), size = Math.min(Number(q.size ?? 10), 100);
      const all = state.services.map((s) => (q.expand?.includes("catalog_info") ? s : { ...s, catalog_info: null }));
      return answer(200, { services: all.slice((page - 1) * size, page * size), page_info: { total: all.length, page, size } });
    }
    m = /^\/v1\/centers\/([^/]+)\/therapists$/.exec(p);
    if (c.method === "GET" && m) {
      if (m[1] !== CENTER) return refuse(400, 502, "Invalid center_id.");
      return answer(200, { therapists: state.therapists });
    }
    if (c.method === "POST" && p === "/v1/bookings") {
      const b = c.body ?? {};
      if (b.center_id !== CENTER || !/^\d{4}-\d{2}-\d{2}$/.test(b.date ?? "") || !Array.isArray(b.guests) || !b.guests.length) return refuse(400, 400, "The request is invalid.");
      for (const g of b.guests) for (const i of g.items ?? []) if (!svc(i.item?.id) || svc(i.item.id)!.catalog_info.can_book !== true) return refuse(400, 502, "One or more services or addons are not available in the catalog.");
      for (const g of b.guests) for (const i of g.items ?? []) if (i.therapist && (i.therapist.gender !== "3" || !staffOnline().includes(i.therapist.id))) return refuse(400, 502, "One or more therapists are not available in catalog.");
      const id = randomUUID();
      state.bookings.set(id, { ...b, id });
      return answer(200, { id, error: null });
    }
    m = /^\/v1\/bookings\/([^/]+)\/slots(\/reserve|\/confirm)?$/.exec(p);
    if (m) {
      const b = state.bookings.get(m[1]);
      if (!b) return refuse(400, 502, "Invalid booking id.");
      if (c.method === "GET" && !m[2]) return answer(200, { slots: slotsFor(b), future_days: [], next_available_day: null, Error: null });
      if (c.method === "POST" && m[2] === "/reserve") {
        if (!b.guests.every((g: any) => g.id)) return refuse(400, 400, "Valid guestid is required to reserve slots.");
        const at = fromLocal(String(c.body?.slot_time ?? ""));
        const item = b.guests[0].items[0];
        const s = svc(item.item.id)!;
        const except = item.invoice_item_id ? state.appointments.find((a) => a.invoice_item_id === item.invoice_item_id)?.appointment_id : undefined;
        const t = Number.isNaN(at) || localParts(at, ZONE).date !== b.date ? null : freeTherapist(s, at, item.therapist?.id, except);
        if (!t) return answer(200, { is_reserved: false, reservation_id: null, expiry_time: null, blocking_time: 0, invoices: null, error: { code: 502, message: "Slot is not available for reservation." } });
        b.hold = { therapist: t, start: at, end: at + s.duration * 60_000, until: now() + 5 * 60_000 };
        const g = state.guests.find((x) => x.id === b.guests[0].id);
        return answer(200, [{ is_reserved: true, reservation_id: randomUUID(), expiry_time: local(b.hold.until), blocking_time: 5, invoices: [{ guest: { Id: g?.id, FirstName: g?.personal_info.first_name, LastName: g?.personal_info.last_name }, invoice_id: null, items: [] }], error: null }]);
      }
      if (c.method === "POST" && m[2] === "/confirm") {
        if (!b.hold || b.hold.until <= now()) return answer(200, { is_confirmed: false, invoice: null, Error: { code: 4072, message: "Sorry, we weren't able to confirm your appointment due to some technical issues. Please try selecting your desired date & time again." } });
        const guest = b.guests[0];
        const item = guest.items[0];
        const s = svc(item.item.id)!;
        let a = item.invoice_item_id ? state.appointments.find((x) => x.invoice_item_id === item.invoice_item_id && x.invoice_id === guest.invoice_id) : undefined;
        if (a) Object.assign(a, { start: b.hold.start, end: b.hold.end, therapist_id: b.hold.therapist });
        else {
          a = { appointment_id: randomUUID(), invoice_id: randomUUID(), invoice_item_id: randomUUID(), group_id: randomUUID(), guest_id: guest.id, service_id: s.id, therapist_id: b.hold.therapist, start: b.hold.start, end: b.hold.end, status: 0, notes: c.body?.notes ?? null, created: now() };
          state.appointments.push(a);
        }
        b.hold = null;
        const g = state.guests.find((x) => x.id === a.guest_id);
        const t = state.therapists.find((x) => x.id === a.therapist_id)!;
        return answer(200, {
          is_confirmed: true,
          invoice: { guest: { Id: g.id, FirstName: g.personal_info.first_name, LastName: g.personal_info.last_name }, invoice_id: a.invoice_id, items: [{ item: { id: s.id, name: s.name, item_type: 0 }, quantity: 1, therapist: { id: t.id, full_name: `${t.personal_info.first_name} ${t.personal_info.last_name}`, first_name: t.personal_info.first_name, last_name: t.personal_info.last_name, nick_name: "" }, room: null, equipment: null, start_time: local(a.start), end_time: local(a.end), invoice_item_id: a.invoice_item_id, appointment_id: a.appointment_id, addons: null, package_services: null }] },
          Error: null,
        });
      }
    }
    m = /^\/v1\/appointments\/([^/]+)$/.exec(p);
    if (c.method === "GET" && m) {
      const a = state.appointments.find((x) => x.appointment_id === m![1]);
      return a ? answer(200, appointmentOut(a)) : refuse(404, 404, "Appointment not found.");
    }
    if (c.method === "GET" && p === "/v1/appointments") {
      if (q.center_id !== CENTER || !q.start_date || !q.end_date) return refuse(400, 400, "The request is invalid.");
      const from = zonedToUtc(q.start_date, 0, ZONE), to = zonedToUtc(addDays(q.end_date, 1), 0, ZONE);
      return answer(200, state.appointments.filter((a) => a.start >= from && a.start < to && (q.include_no_show_cancel === "true" || a.status >= 0)).map(appointmentOut));
    }
    m = /^\/v1\/invoices\/([^/]+)\/cancel$/.exec(p);
    if (c.method === "PUT" && m) {
      const list = state.appointments.filter((a) => a.invoice_id === m![1]);
      if (!list.length) return refuse(400, 428, "Request invoices are Invalid.");
      for (const a of list) Object.assign(a, { status: -1, comments: q.comments });
      return answer(200, { success: true, is_charge_applied: false });
    }
    if (c.method === "GET" && p === "/v1/guests/search") {
      const found = state.guests.filter((g) => (!q.email || g.personal_info.email.toLowerCase() === q.email.toLowerCase()) && (!q.center_id || g.center_id === q.center_id));
      return answer(200, { guests: found, page_Info: { total: found.length, page: 1 } });
    }
    if (c.method === "POST" && p === "/v1/guests") {
      const b = c.body ?? {};
      if (b.center_id !== CENTER || !b.personal_info?.first_name) return refuse(400, 400, "The request is invalid.");
      const g = { id: randomUUID(), code: "", center_id: b.center_id, personal_info: { user_name: "", middle_name: "", email: "", mobile_phone: null, work_phone: null, home_phone: null, gender: 0, ...b.personal_info }, address_info: null, preferences: { receive_transactional_email: false, receive_transactional_sms: false, receive_marketing_email: false, receive_marketing_sms: false, recieve_lp_stmt: true, preferred_therapist: null, ...b.preferences }, tags: null, referral: null, primary_employee: null };
      state.guests.push(g);
      return answer(200, g);
    }
    return refuse(404, 404, "Not found.");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== API) throw new TypeError(`The stand-in for Zenoti was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: init.headers.authorization ?? null, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const auth = /^apikey (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.keys.has(auth)) return answer(401, { Message: "Authorization has been denied for this request." });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // Zenoti did the work, and its answer never arrived.
        await handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return refuse(fault.status, fault.status, "fault");
    }
    return handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Zenoti sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Zenoti, and its answer is lost. */
  const lose = (match: (c: Call) => boolean) => faults.push({ status: 0, times: 1, match, lose: true });
  /** Another center in the same organization. */
  const addCenter = () => state.centers.push(center(OTHER_CENTER, "UTR01", "Lumen Med Spa Utrecht"));
  return { fetch, state, calls, fail, lose, addCenter };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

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

export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+31 6 1234 5678", timezone: "Europe/Amsterdam", language: "nl" };

/** The adapter against a stand-in Zenoti, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; zen?: ReturnType<typeof fakeZenoti> } = {}) {
  const time = opts.time ?? clock();
  const zen = opts.zen ?? fakeZenoti({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createZenoti(e, { store, now: time.now, fetch: zen.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, zen, store, time, bizplug, stranger, connect, env: e };
}
