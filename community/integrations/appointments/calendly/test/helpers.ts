/**
 * A stand-in for Calendly's API v2, answering with the documented shapes (Calendly's published OpenAPI file: users/me,
 * event_types, event_type_available_times, POST /invitees, scheduled_events, their invitees and cancellation, with
 * the documented error titles and messages). It computes open times from a weekly schedule, the event type's length
 * and the events it holds, as Calendly does in principle; it is not Calendly. Where Calendly's answer is not
 * documented (what POST /invitees answers for a time taken since), it answers the documented generic 400.
 * Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createCaller, localParts, MemoryKv, zonedToUtc, addDays, type Env, type Kv } from "../../../kit/src/index.ts";
import { createCalendly } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Brussels (UTC+1): the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const API = "https://api.calendly.com";
/** Not a real token: the stand-in's, shaped as a personal access token (a JWT). */
export const KEY = "eyJraWQiOiJzdGFuZGluIiwidHlwIjoiUEFUIiwiYWxnIjoiRVMyNTYifQ.eyJzdGFuZGluIjp0cnVlfQ.c3RhbmQtaW4tc2lnbmF0dXJl";
export const BASE = "https://adapters.example";
export const ZONE = "Europe/Brussels";
export const USER = `${API}/users/USERSTUDIO000001`;

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

export const NOTE_Q = "Please share anything that will help prepare for our meeting.";
const noteQuestion = { name: NOTE_Q, type: "text", position: 0, enabled: true, required: false, answer_choices: [], include_other: false };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const eventType = (uuid: string, slug: string, name: string, duration: number, extra: Record<string, unknown> = {}): any => ({
  uri: `${API}/event_types/${uuid}`, name, active: true, booking_method: "instant", slug, scheduling_url: `https://calendly.com/studio-dental/${slug}`,
  duration, duration_options: null, start_time_increment: null, kind: "solo", pooling_type: null, type: "StandardEventType", color: "#1a73e8",
  created_at: "2026-01-02T03:04:05.678123Z", updated_at: "2026-01-02T03:04:05.678123Z", internal_note: null, description_plain: "", description_html: "",
  profile: { type: "User", name: "Studio Dental Gent", owner: USER }, secret: false, deleted_at: null, admin_managed: false, position: 0, locale: "en",
  is_paid: false, before_buffer: 0, after_buffer: 0,
  locations: [{ kind: "physical", location: "Veldstraat 1, 9000 Gent", additional_info: "" }],
  custom_questions: [noteQuestion],
  ...extra,
});

export function fixtures() {
  return {
    me: { uri: USER, name: "Studio Dental Gent", slug: "studio-dental", email: "desk@studio.example", scheduling_url: "https://calendly.com/studio-dental", timezone: ZONE, time_notation: "24h", avatar_url: null, created_at: "2026-01-02T03:04:05.678123Z", updated_at: "2026-01-02T03:04:05.678123Z", current_organization: `${API}/organizations/ORGSTUDIO0000001`, resource_type: "User", locale: "en" },
    eventTypes: [
      eventType("CHECKUP000000001", "check-up", "Check-up and cleaning", 45, { description_plain: "Exam, scale and polish.", description_html: "<p>Exam, <b>scale</b> and polish.</p>" }),
      eventType("CONSULT000000001", "implant-consult", "Implant consultation", 30, { locations: [{ kind: "google_conference" }], custom_questions: [{ name: "Phone number", type: "phone_number", position: 0, enabled: true, required: true, answer_choices: [], include_other: false }, { ...noteQuestion, position: 1 }] }),
      eventType("WHITENING0000001", "whitening", "Whitening", 60, { is_paid: true }),
      eventType("INTAKE0000000001", "insurance-intake", "Intake with insurance", 30, { custom_questions: [{ name: "Insurance number", type: "string", position: 0, enabled: true, required: true, answer_choices: [], include_other: false }] }),
      eventType("CLASS00000000001", "brushing-class", "Brushing class for kids", 60, { kind: "group" }),
      eventType("SECRET0000000001", "staff-meeting", "Staff meeting", 60, { secret: true }),
      eventType("POLL000000000001", "poll", "Find a time", 30, { booking_method: "poll" }),
      eventType("CALLBACK00000001", "callback", "Call back", 20, { locations: [{ kind: "outbound_call" }], custom_questions: [] }),
    ],
    hours: [
      { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "12:30" },
      { days: ["mon", "tue", "wed", "thu", "fri"], start: "13:30", end: "17:00" },
      { days: ["sat", "sun"], start: "10:00", end: "12:00" },
    ],
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** "2027-03-29T07:00:00.000000Z": an instant as Calendly writes one. */
export const calTime = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeCalendly(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, events: [] as any[], invitees: [] as any[], keys: new Set([KEY]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, title: string, message: string) => answer(status, { title, message });
  const invalid = (message = "The supplied parameters are invalid.") => error(400, "Invalid Argument", message);
  const notFound = () => error(404, "Resource Not Found", "The server could not find the requested resource.");
  const type = (uri: unknown) => f.eventTypes.find((e) => e.uri === uri);

  /** Open start times of an event type between two instants: the weekly hours, the length, the events held. */
  function open(e: ReturnType<typeof eventType>, from: number, to: number): number[] {
    const length = e.duration * 60_000;
    const step = (e.start_time_increment ?? e.duration) as number;
    const out: number[] = [];
    for (let day = addDays(localParts(from, ZONE).date, -1); day <= addDays(localParts(to, ZONE).date, 1); day = addDays(day, 1)) {
      const weekday = localParts(zonedToUtc(day, 720, ZONE), ZONE).day;
      for (const w of f.hours.filter((h) => h.days.includes(weekday))) {
        for (let m = minutes(w.start); m + e.duration <= minutes(w.end); m += step) {
          const at = zonedToUtc(day, m, ZONE);
          if (localParts(at, ZONE).minutes !== m) continue;
          if (at < from || at >= to || at < now()) continue;
          if (state.events.some((x) => x.status === "active" && Date.parse(x.start_time) < at + length && Date.parse(x.end_time) > at)) continue;
          out.push(at);
        }
      }
    }
    return [...new Set(out)].sort((a, b) => a - b);
  }

  function make(e: ReturnType<typeof eventType>, start: number, invitee: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const at = calTime(now());
    const eventUuid = randomUUID();
    const ev = {
      uri: `${API}/scheduled_events/${eventUuid}`, name: e.name, meeting_notes_plain: null, meeting_notes_html: null, status: "active",
      start_time: calTime(start), end_time: calTime(start + e.duration * 60_000), event_type: e.uri, location: e.locations?.[0] ?? null,
      invitees_counter: { total: 1, active: 1, limit: 1 }, created_at: at, updated_at: at,
      event_memberships: [{ user: USER, user_email: "desk@studio.example", user_name: "Studio Dental Gent" }], event_guests: [],
    };
    const inv = {
      uri: `${ev.uri}/invitees/${randomUUID()}`, email: invitee.email, first_name: null, last_name: null, name: invitee.name, status: "active",
      questions_and_answers: [], timezone: invitee.timezone, event: ev.uri, created_at: at, updated_at: at, tracking: { utm_campaign: null, utm_source: null, utm_medium: null, utm_content: null, utm_term: null, salesforce_uuid: null },
      text_reminder_number: null, rescheduled: false, old_invitee: null, new_invitee: null, cancel_url: `https://calendly.com/cancellations/${randomBytes(8).toString("hex")}`,
      reschedule_url: `https://calendly.com/reschedulings/${randomBytes(8).toString("hex")}`, routing_form_submission: null, payment: null, no_show: null, reconfirmation: null,
      scheduling_method: "api", invitee_scheduled_by: USER, ...extra,
    };
    state.events.push(ev);
    state.invitees.push(inv);
    return { ev, inv };
  }

  async function handle(c: Call): Promise<Response> {
    const q = c.query;
    if (c.method === "GET" && c.path === "/users/me") return answer(200, { resource: f.me });
    if (c.method === "GET" && c.path === "/event_types") {
      if (!q.user && !q.organization) return invalid();
      if (q.user && q.user !== USER) return error(403, "Permission Denied", "This user is not in your organization");
      const rows = f.eventTypes.filter((e) => q.active === undefined || String(e.active) === q.active);
      const count = Number(q.count ?? 20);
      const from = q.page_token ? Number(q.page_token) : 0;
      const next = from + count < rows.length ? String(from + count) : null;
      return answer(200, { collection: rows.slice(from, from + count), pagination: { count, next_page: null, previous_page: null, next_page_token: next, previous_page_token: null } });
    }
    if (c.method === "GET" && c.path === "/event_type_available_times") {
      const e = type(q.event_type);
      if (!e) return notFound();
      const from = Date.parse(q.start_time);
      const to = Date.parse(q.end_time);
      if (Number.isNaN(from) || Number.isNaN(to) || from < now() || to <= from || to - from > 31 * 86_400_000) return invalid();
      return answer(200, { collection: open(e, from, to).map((at) => ({ status: "available", invitees_remaining: 1, start_time: calTime(at), scheduling_url: `${e.scheduling_url}/${calTime(at)}?month=${localParts(at, ZONE).date.slice(0, 7)}` })) });
    }
    if (c.method === "POST" && c.path === "/invitees") {
      const b = c.body ?? {};
      const e = type(b.event_type);
      if (!e) return notFound();
      if (e.is_paid) return invalid("Event types that require payment cannot be scheduled via the API.");
      if (typeof b.start_time !== "string" || !/Z$/.test(b.start_time)) return invalid();
      if (!b.invitee?.email || !b.invitee?.timezone || (!b.invitee?.name && !b.invitee?.first_name)) return invalid();
      const kinds = (e.locations ?? []).map((l: { kind: string }) => l.kind);
      if (b.location && !kinds.includes(b.location.kind)) return invalid("Specified location kind is not configured for this event type.");
      if (b.location && ["physical", "custom", "outbound_call", "ask_invitee"].includes(b.location.kind) && !b.location.location) return invalid();
      const qa = (b.questions_and_answers ?? []) as { question: string; answer: string; position: number }[];
      if (qa.some((a) => !e.custom_questions.some((x: { name: string }) => x.name === a.question))) return invalid();
      if (e.custom_questions.some((x: { enabled: boolean; required: boolean; name: string }) => x.enabled && x.required && !qa.some((a) => a.question === x.name && a.answer))) return invalid("Required Questions and Answers cannot be blank.");
      const start = Date.parse(b.start_time);
      if (!open(e, start, start + 1).includes(start)) return invalid();
      const { inv } = make(e, start, b.invitee, { questions_and_answers: qa, ...(b.tracking ? { tracking: b.tracking } : {}) });
      return answer(201, { resource: inv });
    }
    if (c.method === "GET" && c.path === "/scheduled_events") {
      if (q.user !== USER) return invalid();
      const rows = state.events.filter((ev) => (!q.status || ev.status === q.status) && (!q.min_start_time || Date.parse(ev.start_time) >= Date.parse(q.min_start_time)) && (!q.max_start_time || Date.parse(ev.start_time) <= Date.parse(q.max_start_time)) && (!q.invitee_email || state.invitees.some((i) => i.event === ev.uri && i.email === q.invitee_email)));
      return answer(200, { collection: rows.slice(0, Number(q.count ?? 20)), pagination: { count: Number(q.count ?? 20), next_page: null, previous_page: null, next_page_token: null, previous_page_token: null } });
    }
    const one = /^\/scheduled_events\/([^/]+)(\/cancellation|\/invitees(?:\/([^/]+))?)?$/.exec(c.path);
    if (one) {
      const ev = state.events.find((x) => x.uri === `${API}/scheduled_events/${one[1]}`);
      if (!ev) return notFound();
      if (c.method === "GET" && !one[2]) return answer(200, { resource: ev });
      if (c.method === "GET" && one[2]?.startsWith("/invitees")) {
        if (one[3]) {
          const inv = state.invitees.find((i) => i.uri === `${ev.uri}/invitees/${one[3]}`);
          return inv ? answer(200, { resource: inv }) : notFound();
        }
        const rows = state.invitees.filter((i) => i.event === ev.uri && (!q.email || i.email === q.email));
        return answer(200, { collection: rows, pagination: { count: rows.length, next_page: null, previous_page: null, next_page_token: null, previous_page_token: null } });
      }
      if (c.method === "POST" && one[2] === "/cancellation") {
        if (ev.status === "canceled") return error(403, "Permission Denied", "Event is already canceled");
        if (Date.parse(ev.start_time) <= now()) return error(403, "Permission Denied", "Event in the past");
        const at = calTime(now());
        const cancellation = { canceled_by: "Studio Dental Gent", reason: c.body?.reason ?? null, canceler_type: "host", created_at: at };
        Object.assign(ev, { status: "canceled", cancellation, updated_at: at });
        for (const i of state.invitees.filter((x) => x.event === ev.uri)) Object.assign(i, { status: "canceled", cancellation, updated_at: at });
        return answer(201, { resource: cancellation });
      }
    }
    return notFound();
  }

  /** The invitee moves the appointment on Calendly's own reschedule page: a new event, the old one canceled. */
  function rescheduleOnPage(eventUuid: string, start: number) {
    const ev = state.events.find((x) => x.uri.endsWith(`/${eventUuid}`))!;
    const old = state.invitees.find((i) => i.event === ev.uri)!;
    const e = type(ev.event_type)!;
    const { inv } = make(e, start, { name: old.name, email: old.email, timezone: old.timezone }, { old_invitee: old.uri, tracking: old.tracking });
    const at = calTime(now());
    Object.assign(ev, { status: "canceled", updated_at: at });
    Object.assign(old, { status: "canceled", rescheduled: true, new_invitee: inv.uri, updated_at: at });
    return inv;
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== API) throw new TypeError(`The stand-in for Calendly was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.keys.has(auth)) return error(401, "Unauthenticated", "The access token is invalid");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // Calendly did the work, and its answer never arrived.
        await handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return error(fault.status, "Fault", "fault");
    }
    return handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Calendly sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Calendly, and its answer is lost. */
  const lose = (match: (c: Call) => boolean) => faults.push({ status: 0, times: 1, match, lose: true });
  return { fetch, state, calls, fail, lose, rescheduleOnPage };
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

export const FIELDS = { access_token: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels", language: "nl" };

/** The adapter against a stand-in Calendly, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; cal?: ReturnType<typeof fakeCalendly> } = {}) {
  const time = opts.time ?? clock();
  const cal = opts.cal ?? fakeCalendly({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createCalendly(e, { store, now: time.now, fetch: cal.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, cal, store, time, bizplug, stranger, connect, env: e };
}
