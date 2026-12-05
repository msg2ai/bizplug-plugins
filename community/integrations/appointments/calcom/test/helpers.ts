/**
 * A stand-in for Cal.com's API v2, answering with the documented shapes (the OpenAPI block of each reference page at
 * https://cal.com/docs/api-reference/v2: me, event-types, schedules/default, slots, bookings and a booking's cancel and
 * reschedule). It computes open times from a weekly schedule, the event type's length, minimum notice and the
 * bookings it holds, as Cal.com does in principle; it is not Cal.com. It is stricter than the real one in one way: a
 * call without the `cal-api-version` its page names is refused (400), where Cal.com would answer an older version.
 * Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createCaller, localParts, MemoryKv, zonedToUtc, addDays, type Env, type Kv } from "../../../kit/src/index.ts";
import { VERSIONS } from "../src/calcom.ts";
import { createCalcom } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Brussels (UTC+1): the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const API = "https://api.cal.com/v2";
/** Not a real key: the stand-in's. Cal.com's live keys start with cal_live_. */
export const KEY = "cal_live_standin0000000000000000000000";
export const BASE = "https://adapters.example";
export const ZONE = "Europe/Brussels";

export type Call = { method: string; path: string; query: Record<string, string>; version: string | null; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const field = (f: string, required: boolean, extra: Record<string, unknown> = {}) => ({ field: f, slug: f, type: f === "email" ? "email" : "text", label: f, required, hidden: false, ...extra });
const SYSTEM = [field("name", true), field("email", true), field("location", false), field("title", false, { hidden: true }), field("notes", false), field("guests", false), field("rescheduleReason", false, { hidden: true }), field("attendeePhoneNumber", false, { hidden: true })];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const eventType = (id: number, slug: string, title: string, length: number, extra: Record<string, unknown> = {}): any => ({
  id, slug, title, lengthInMinutes: length, description: "", locations: [{ type: "address", address: "Veldstraat 1, Gent", public: true }],
  disableGuests: false, slotInterval: null, minimumBookingNotice: 120, beforeEventBuffer: 0, afterEventBuffer: 0, recurrence: null, metadata: {},
  price: 0, currency: "usd", lockTimeZoneToggleOnBookingPage: false, seatsPerTimeSlot: null, forwardParamsSuccessRedirect: true, successRedirectUrl: null,
  isInstantEvent: false, scheduleId: null, hidden: false, bookingRequiresAuthentication: false, ownerId: 41, users: [], bookingUrl: `https://cal.com/studio-dental/${slug}`,
  bookingFields: SYSTEM, ...extra,
});

export function fixtures() {
  return {
    me: { id: 41, uuid: "3f2504e0-4f89-41d3-9a0c-0305e82c3301", username: "studio-dental", email: "desk@studio.example", name: "Studio Dental Gent", avatarUrl: null, bio: null, timeFormat: 24, defaultScheduleId: 7, weekStart: "Monday", timeZone: ZONE, locale: "nl", organizationId: null },
    eventTypes: [
      eventType(1201, "check-up", "Check-up and cleaning", 45, { description: "Exam, <b>scale</b> and polish." }),
      eventType(1202, "implant-consult", "Implant consultation", 30, { lengthInMinutesOptions: [30, 60], confirmationPolicy: { type: "always", blockUnconfirmedBookingsInBooker: true } }),
      eventType(1203, "whitening", "Whitening", 60, { price: 25000, currency: "eur" }),
      eventType(1204, "urgent", "Urgent check", 20, { minimumBookingNotice: 0, confirmationPolicy: { type: "time", noticeThreshold: { unit: "hours", count: 24 }, blockUnconfirmedBookingsInBooker: true } }),
      eventType(1205, "staff-meeting", "Staff meeting", 60, { hidden: true }),
      eventType(1206, "hygiene-class", "Brushing class for kids", 60, { seats: { seatsPerTimeSlot: 6, showAttendeeInfo: false, showAvailabilityCount: true } }),
      eventType(1207, "insurance-intake", "Intake with insurance", 30, { bookingFields: [...SYSTEM, { field: "custom", slug: "insurance-number", type: "shortText", label: "Insurance number", required: true, hidden: false, disableOnPrefill: false }] }),
    ],
    schedule: {
      id: 7, ownerId: 41, name: "Opening hours", timeZone: ZONE, isDefault: true, overrides: [],
      availability: [
        { days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], startTime: "09:00", endTime: "12:30" },
        { days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], startTime: "13:30", endTime: "17:00" },
        { days: ["Saturday", "Sunday"], startTime: "10:00", endTime: "12:00" },
      ],
    },
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const DAYS: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** "2027-03-29T09:00:00.000+02:00": an instant as Cal.com writes a slot, in the time zone asked for. */
export function withOffset(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const local = `${p.date}T${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}:${String(p.seconds).padStart(2, "0")}`;
  const off = Math.round((Date.parse(`${local}Z`) - ms) / 60_000);
  const sign = off < 0 ? "-" : "+";
  return `${local}.000${sign}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`;
}

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeCalcom(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, bookings: [] as any[], keys: new Set([KEY]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let nextId = 9000;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ok = (data: unknown, status = 200) => answer(status, { status: "success", data });
  const error = (status: number, code: string, message: string) => answer(status, { status: "error", timestamp: new Date(now()).toISOString(), path: "", error: { code, message } });
  const type = (id: unknown) => f.eventTypes.find((e) => e.id === Number(id));
  const lengthOk = (e: ReturnType<typeof type>, d: number) => !!e && (d === e.lengthInMinutes || ((e as { lengthInMinutesOptions?: number[] }).lengthInMinutesOptions ?? []).includes(d));
  const blocking = (b: any, except?: string) => b.uid !== except && (b.status === "accepted" || (b.status === "pending" && type(b.eventTypeId)?.confirmationPolicy?.blockUnconfirmedBookingsInBooker)); // eslint-disable-line @typescript-eslint/no-explicit-any

  /** Open start times of an event type between two instants: the schedule's windows, the length, the notice, the bookings. */
  function open(e: NonNullable<ReturnType<typeof type>>, from: number, to: number, length: number, except?: string): number[] {
    const tz = f.schedule.timeZone;
    const step = (e.slotInterval as number | null) ?? length;
    const out: number[] = [];
    for (let day = addDays(localParts(from, tz).date, -1); day <= addDays(localParts(to, tz).date, 1); day = addDays(day, 1)) {
      const weekday = DAYS[localParts(zonedToUtc(day, 720, tz), tz).day];
      for (const w of f.schedule.availability.filter((a) => a.days.includes(weekday))) {
        for (let m = minutes(w.startTime); m + length <= minutes(w.endTime); m += step) {
          const at = zonedToUtc(day, m, tz);
          // A local time the clocks skipped is not a time of the schedule.
          if (localParts(at, tz).minutes !== m) continue;
          if (at < from || at > to || at < now() + e.minimumBookingNotice * 60_000) continue;
          if (state.bookings.some((b) => blocking(b, except) && Date.parse(b.start) < at + length * 60_000 && Date.parse(b.end) > at)) continue;
          out.push(at);
        }
      }
    }
    return [...new Set(out)].sort((a, b) => a - b);
  }

  const status = (e: NonNullable<ReturnType<typeof type>>, start: number) => {
    const p = e.confirmationPolicy as { type?: string; noticeThreshold?: { unit: string; count: number } } | undefined;
    if (!p) return "accepted";
    if (p.type === "always") return "pending";
    const ms = (p.noticeThreshold?.count ?? 0) * (p.noticeThreshold?.unit === "hours" ? 3_600_000 : 60_000);
    return start - now() < ms ? "pending" : "accepted";
  };

  const bookingFrom = (e: NonNullable<ReturnType<typeof type>>, start: number, length: number, attendee: any, extra: Record<string, unknown>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const at = new Date(now()).toISOString();
    return {
      id: nextId++, uid: randomBytes(16).toString("base64url").slice(0, 22), title: `${e.title} between Studio Dental Gent and ${attendee.name}`, description: "",
      hosts: [{ id: 41, name: "Studio Dental Gent", email: "desk@studio.example", username: "studio-dental", timeZone: ZONE }],
      status: status(e, start), start: new Date(start).toISOString(), end: new Date(start + length * 60_000).toISOString(), duration: length,
      eventTypeId: e.id, eventType: { id: e.id, slug: e.slug }, location: "Veldstraat 1, Gent", absentHost: false, createdAt: at, updatedAt: at,
      attendees: [{ name: attendee.name, email: attendee.email, displayEmail: attendee.email, timeZone: attendee.timeZone, language: attendee.language ?? "en", absent: false, ...(attendee.phoneNumber ? { phoneNumber: attendee.phoneNumber } : {}) }],
      guests: [], ...extra,
    };
  };

  const needs = (c: Call, version: string) => (c.version === version ? null : error(400, "BadRequestException", `cal-api-version must be ${version} (stand-in)`));

  async function handle(c: Call): Promise<Response> {
    const q = c.query;
    if (c.method === "GET" && c.path === "/me") return ok(f.me);
    if (c.method === "GET" && c.path === "/event-types") return needs(c, VERSIONS.eventTypes) ?? ok(f.eventTypes);
    if (c.method === "GET" && c.path === "/schedules/default") return needs(c, VERSIONS.schedules) ?? ok(f.schedule);
    if (c.method === "GET" && c.path === "/slots") {
      const wrong = needs(c, VERSIONS.slots);
      if (wrong) return wrong;
      const e = type(q.eventTypeId);
      if (!e) return error(404, "NotFoundException", "Event type not found");
      if (!q.start || !q.end) return error(400, "BadRequestException", "start and end are required");
      const from = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(q.start) ? `${q.start}T00:00:00Z` : q.start);
      const to = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(q.end) ? `${q.end}T23:59:59Z` : q.end);
      const length = q.duration ? Number(q.duration) : e.lengthInMinutes;
      if (!lengthOk(e, length)) return error(400, "BadRequestException", "duration not allowed");
      const tz = q.timeZone || "UTC";
      const data: Record<string, { start: string; end?: string }[]> = {};
      for (const at of open(e, from, to, length, q.bookingUidToReschedule)) {
        const key = localParts(at, tz).date;
        (data[key] ??= []).push({ start: withOffset(at, tz), ...(q.format === "range" ? { end: withOffset(at + length * 60_000, tz) } : {}) });
      }
      return ok(data);
    }
    if (c.method === "POST" && c.path === "/bookings") {
      const wrong = needs(c, VERSIONS.booking);
      if (wrong) return wrong;
      const b = c.body ?? {};
      const e = type(b.eventTypeId);
      if (!e) return error(404, "NotFoundException", "Event type not found");
      if (typeof b.start !== "string" || !/Z$/.test(b.start)) return error(400, "BadRequestException", "start must be UTC");
      if (!b.attendee?.name || !b.attendee?.timeZone || !b.attendee?.email) return error(400, "BadRequestException", "attendee name, email and timeZone are required");
      if (b.metadata && (Object.keys(b.metadata).length > 50 || Object.entries(b.metadata).some(([k, v]) => k.length > 40 || typeof v !== "string" || v.length > 500))) return error(400, "BadRequestException", "metadata");
      if (e.price > 0) return error(400, "BadRequestException", "This event type requires payment (stand-in)");
      const missing = (e.bookingFields as { slug: string; required: boolean; hidden: boolean; field: string }[]).find((x) => x.field === "custom" && x.required && !x.hidden && !(b.bookingFieldsResponses ?? {})[x.slug]);
      if (missing) return error(400, "BadRequestException", `Missing required booking field ${missing.slug}`);
      const length = b.lengthInMinutes ?? e.lengthInMinutes;
      if (!lengthOk(e, length)) return error(400, "BadRequestException", "lengthInMinutes not allowed");
      const start = Date.parse(b.start);
      if (!open(e, start, start, length).includes(start)) return error(400, "BadRequestException", "User either already has booking at this time or is not available");
      const made = bookingFrom(e, start, length, b.attendee, { metadata: b.metadata ?? {}, bookingFieldsResponses: { name: b.attendee.name, email: b.attendee.email, ...(b.bookingFieldsResponses ?? {}) } });
      state.bookings.push(made);
      return ok(made, 201);
    }
    if (c.method === "GET" && c.path === "/bookings") {
      const wrong = needs(c, VERSIONS.bookings);
      if (wrong) return wrong;
      const rows = state.bookings.filter((b) => (!q.eventTypeId || String(b.eventTypeId) === q.eventTypeId) && (!q.attendeeEmail || b.attendees.some((a: { email: string }) => a.email === q.attendeeEmail)) && (!q.afterStart || Date.parse(b.start) >= Date.parse(q.afterStart)) && (!q.beforeEnd || Date.parse(b.end) <= Date.parse(q.beforeEnd)));
      const limit = Number(q.limit ?? 50);
      const from = q.cursor ? Number(q.cursor) : 0;
      const page = rows.slice(from, from + limit);
      return answer(200, { status: "success", data: page, pagination: { nextCursor: from + limit < rows.length ? String(from + limit) : null, hasMore: from + limit < rows.length } });
    }
    const one = /^\/bookings\/([^/]+)(\/cancel|\/reschedule)?$/.exec(c.path);
    if (one) {
      const wrong = needs(c, VERSIONS.booking);
      if (wrong) return wrong;
      const b = state.bookings.find((x) => x.uid === decodeURIComponent(one[1]));
      if (!b) return error(404, "NotFoundException", "Booking not found");
      if (c.method === "GET" && !one[2]) return ok(b);
      if (c.method === "POST" && one[2] === "/cancel") {
        if (b.status === "cancelled" || b.status === "rejected") return error(400, "BadRequestException", "This booking has already been cancelled.");
        if (type(b.eventTypeId)?.disableCancelling?.disabled) return error(400, "BadRequestException", "Cancelling is disabled for this event type.");
        Object.assign(b, { status: "cancelled", cancellationReason: c.body?.cancellationReason, updatedAt: new Date(now()).toISOString() });
        return ok(b);
      }
      if (c.method === "POST" && one[2] === "/reschedule") {
        const e = type(b.eventTypeId)!;
        if (b.status === "cancelled" || b.status === "rejected") return error(400, "BadRequestException", "Cannot reschedule a cancelled booking.");
        const start = Date.parse(c.body?.start);
        const length = c.body?.lengthInMinutes ?? b.duration;
        if (Number.isNaN(start) || !open(e, start, start, length, b.uid).includes(start)) return error(400, "BadRequestException", "User either already has booking at this time or is not available");
        const moved = bookingFrom(e, start, length, b.attendees[0], { metadata: b.metadata, bookingFieldsResponses: b.bookingFieldsResponses, rescheduledFromUid: b.uid, reschedulingReason: c.body?.reschedulingReason });
        Object.assign(b, { status: "cancelled", rescheduled: true, rescheduledToUid: moved.uid, updatedAt: new Date(now()).toISOString() });
        state.bookings.push(moved);
        return ok(moved, 201);
      }
    }
    return error(404, "NotFoundException", "Not found");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Cal.com was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/v2/, ""), query: Object.fromEntries(url.searchParams), version: init.headers["cal-api-version"] ?? null, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.keys.has(auth)) return error(401, "UnauthorizedException", "Invalid API key");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // Cal.com did the work, and its answer never arrived.
        await handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return error(fault.status, "Fault", "fault");
    }
    return handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Cal.com sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Cal.com, and its answer is lost. */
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

export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels", language: "nl" };

/** The adapter against a stand-in Cal.com, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; cal?: ReturnType<typeof fakeCalcom> } = {}) {
  const time = opts.time ?? clock();
  const cal = opts.cal ?? fakeCalcom({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createCalcom(e, { store, now: time.now, fetch: cal.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, cal, store, time, bizplug, stranger, connect, env: e };
}
