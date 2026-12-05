/**
 * A stand-in for SimplyBook.me's JSON-RPC API, written from its documentation (src/system.ts names the pages): the
 * login service (getToken, getUserToken), the public service with X-Company-Login and X-Token, the admin service with
 * X-User-Token. It answers in the documented forms, oddities included: lists as objects keyed by id, numbers as text,
 * prices as "65.0000", the company's time zone written "Europe Brussels", dates and times in the company's own time,
 * JSON-RPC errors with their documented codes. No network and no account: `npm test` and `npm run demo` run on this.
 */
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, addDays, createCaller, localParts, zonedToUtc, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Brussels (UTC+1); the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const BASE = "https://simplybook.adapter.example";
export const API = "https://user-api.simplybook.me";
export const LOGIN = "studiogent";
export const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
export const USER = "admin@studio.example";
export const USER_KEY = "api_user_key_4f2a9c7d1e8b";
/** The connect fields BizPlug sends for this stand-in's company. */
export const FIELDS = { company_login: LOGIN, api_key: KEY, secret_key: SECRET };
export const ADMIN_FIELDS = { ...FIELDS, user_login: USER, user_api_key: USER_KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels", language: "nl" };
/** Monday 2027-03-29, 09:00 in Brussels, now on summer time (UTC+2). */
export const MONDAY_9 = "2027-03-29T07:00:00Z";

const ZONE = "Europe/Brussels";
/** Monday to Friday, 09:00 to 12:00 and 13:00 to 17:00, company time. */
const HOURS: Record<string, [number, number][]> = Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((d) => [d, [[9 * 60, 12 * 60], [13 * 60, 17 * 60]]]));
/** getEventList's documented form: keyed by id, everything as text. */
const EVENTS: Record<string, Record<string, unknown>> = {
  "1": { id: "1", name: "Check-up and cleaning", duration: "45", hide_duration: "0", description: "<p>Exam, <b>scale</b> and polish.</p>", picture: null, is_public: "1", is_active: "1", position: "0", is_recurring: "0", price: "65.0000", currency: "EUR", unit_map: { "7": null, "9": null } },
  "2": { id: "2", name: "Implant consultation", duration: "30", hide_duration: "0", description: "", is_public: "1", is_active: "1", position: "1", is_recurring: "0", price: "0.0000", currency: "EUR", unit_map: { "7": null } },
  "3": { id: "3", name: "Whitening", duration: "60", hide_duration: "0", description: "Paid when booking.", is_public: "1", is_active: "1", position: "2", is_recurring: "0", price: "250.0000", currency: "EUR" },
  "4": { id: "4", name: "Weekly therapy", duration: "30", hide_duration: "0", is_public: "1", is_active: "1", position: "3", is_recurring: "1", price: null, currency: "EUR" },
  "5": { id: "5", name: "Old service", duration: "30", is_public: "1", is_active: "0", position: "4", is_recurring: "0", price: "10.0000", currency: "EUR" },
};
const UNITS: Record<string, Record<string, unknown>> = {
  "7": { id: "7", name: "Dr. An Peeters", phone: "", description: "", email: "an@studio.example", is_active: "1", is_visible: "1", position: "1", qty: "1" },
  "9": { id: "9", name: "Dr. Bram Claes", phone: "", description: "", email: "bram@studio.example", is_active: "1", is_visible: "1", position: "2", qty: "1" },
};
/** Times start every half hour, at least an hour from now. */
const STEP = 30;
const LEAD_MS = 60 * 60_000;

export type Call = { path: string; method: string; params: unknown[]; headers: Record<string, string> };
type Held = { id: string; event: string; unit: string; start: number; end: number; confirmed: boolean; hash: string; email: string };

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
const pad = (n: number) => String(n).padStart(2, "0");
/** An instant as the company's "Y-m-d H:i:s". */
const companyText = (ms: number) => {
  const p = localParts(ms, ZONE);
  return `${p.date} ${pad(Math.floor(p.minutes / 60))}:${pad(p.minutes % 60)}:${pad(p.seconds)}`;
};
const fromCompany = (date: string, time: string) => zonedToUtc(date, Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)), ZONE);

/**
 * `on` may answer any call itself (an error, another shape); `lose` makes the next booking happen with its answer
 * lost; `approve`, `fields` and `payments` turn on the Approve booking, Additional fields and Accept payments Custom
 * Features (with Accept payments, every service with a price is paid when booking).
 */
export function fakeSystem(opts: { now?: () => number; on?: (c: Call) => Response | undefined; approve?: boolean; fields?: boolean; payments?: boolean } = {}) {
  const now = opts.now ?? (() => NOW);
  const keys = new Set([KEY]);
  const userKeys = new Set([USER_KEY]);
  const tokens = new Set<string>();
  const userTokens = new Set<string>();
  const calls: Call[] = [];
  const bookings = new Map<string, Held>();
  let next = 434;
  let loseNext = false;
  const answer = (id: unknown, result: unknown) => new Response(JSON.stringify({ result, id, jsonrpc: "2.0" }), { status: 200, headers: { "content-type": "application/json" } });
  const error = (id: unknown, code: number, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status: 200, headers: { "content-type": "application/json" } });
  const busy = (unit: string, start: number, end: number, except?: string) => [...bookings.values()].some((b) => b.id !== except && b.unit === unit && b.confirmed && b.start < end && start < b.end);
  const unitsFor = (event: string) => Object.keys((EVENTS[event]?.unit_map as Record<string, unknown> | undefined) ?? UNITS);
  /** True when `unit` (or, for null, any of the event's units) is free for the event at `start`, within working hours. */
  function free(event: string, unit: string | null, start: number, except?: string): string[] {
    const e = EVENTS[event];
    if (!e || e.is_active !== "1") return [];
    const length = Number(e.duration) * 60_000;
    const p = localParts(start, ZONE);
    const hours = HOURS[p.day] ?? [];
    const inHours = hours.some(([o, c]) => p.minutes >= o && p.minutes + Number(e.duration) <= c) && p.minutes % STEP === 0 && p.seconds === 0;
    if (!inHours || start < now() + LEAD_MS) return [];
    return (unit === null ? unitsFor(event) : unitsFor(event).filter((u) => u === unit)).filter((u) => !busy(u, start, start + length, except));
  }
  const shown = (b: Held) => ({ id: b.id, event_id: b.event, unit_id: b.unit, client_id: "34", start_date_time: companyText(b.start), end_date_time: companyText(b.end), is_confirmed: b.confirmed ? "1" : "0", code: `h8vc${b.id}`, hash: b.hash });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.origin !== API) throw new TypeError(`The stand-in was asked for another address: ${u.origin}`);
    const rpc = JSON.parse(init.body ?? "{}") as { jsonrpc?: string; method?: string; params?: unknown[]; id?: unknown };
    const call: Call = { path: u.pathname, method: String(rpc.method), params: rpc.params ?? [], headers: init.headers };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (rpc.jsonrpc !== "2.0" || init.method !== "POST") return error(rpc.id, -32600, "Invalid Request");
    const [a, b, c, d, e2, f] = call.params as unknown[];

    if (u.pathname === "/login") {
      if (call.method === "getToken") {
        if (a !== LOGIN || !keys.has(String(b))) return error(rpc.id, -32600, "Access denied");
        const t = randomBytes(24).toString("hex");
        tokens.add(t);
        return answer(rpc.id, t);
      }
      if (call.method === "getUserToken") {
        if (a !== LOGIN || b !== USER || !userKeys.has(String(c))) return error(rpc.id, -32600, "Access denied");
        const t = randomBytes(24).toString("hex");
        userTokens.add(t);
        return answer(rpc.id, t);
      }
      return error(rpc.id, -32601, "Method not found");
    }
    if (call.headers["x-company-login"] !== LOGIN) return error(rpc.id, -32600, "Access denied");

    if (u.pathname === "/admin/") {
      if (!userTokens.has(call.headers["x-user-token"] ?? "")) return error(rpc.id, -32600, "Access denied");
      if (call.method === "cancelBooking") {
        const held = bookings.get(String(a));
        if (!held) return error(rpc.id, -32080, "Appointment couldn't be found");
        held.confirmed = false;
        return answer(rpc.id, true);
      }
      return error(rpc.id, -32601, "Method not found");
    }
    if (u.pathname !== "/") return new Response("Not found", { status: 404 });
    if (!tokens.has(call.headers["x-token"] ?? "")) return error(rpc.id, -32600, "Access denied");

    switch (call.method) {
      case "getCompanyInfo":
        return answer(rpc.id, { login: LOGIN, name: "Studio Dental Gent", description: "<p>Family dentistry.</p>", address1: "", address2: "Veldstraat 1, ", city: "Gent", country_id: "BE", lat: "51.05", lng: "3.72", email: "info@studio.example", phone: "+32 9 123 45 67", web: "https://studio.example", logo: null, address: "BE, Gent, Veldstraat 1, ", timezone: "Europe Brussels", show_in_client_timezone: false, timeframe: "30", timeline_type: "modern_week" });
      case "getEventList":
        return answer(rpc.id, Object.fromEntries(Object.entries(EVENTS).filter(([, e]) => a !== true || e.is_public === "1")));
      case "getUnitList":
        return answer(rpc.id, UNITS);
      case "getPluginStatuses":
        return answer(rpc.id, Object.fromEntries((a as string[]).map((n) => [n, n === "paid_events" ? Boolean(opts.payments) : n === "approve_booking" ? Boolean(opts.approve) : n === "event_field" ? Boolean(opts.fields) : false])));
      case "getCompanyParam":
        return a === "require_fields" ? answer(rpc.id, "email") : error(rpc.id, -32602, "Invalid params");
      case "getAdditionalFields":
        return answer(rpc.id, opts.fields ? [{ name: "b0657bafaec7a2c9800b923f959f8163", title: "Insurance number", type: "text", values: null, default: null, is_null: "0", on_main_page: 1, pos: 1, value: null }] : []);
      case "getStartTimeMatrix": {
        const event = String(c);
        const unit = d === null || d === undefined ? null : String(d);
        const out: Record<string, string[]> = {};
        for (let day = String(a); day <= String(b); day = addDays(day, 1)) {
          out[day] = [];
          for (let m = 0; m < 24 * 60; m += STEP) {
            const time = `${pad(Math.floor(m / 60))}:${pad(m % 60)}:00`;
            const at = fromCompany(day, time);
            if (localParts(at, ZONE).minutes !== m) continue;
            if (free(event, unit, at).length) out[day].push(time);
          }
        }
        return answer(rpc.id, out);
      }
      case "getAvailableUnits": {
        const [date, time] = String(b).split(" ");
        return answer(rpc.id, free(String(a), null, fromCompany(date, time)).map(Number));
      }
      case "book": {
        const event = String(a);
        const unit = String(b);
        const start = fromCompany(String(c), String(d));
        const client = e2 as { name?: string; email?: string };
        if (!client?.name || !client?.email) return error(rpc.id, -32602, "Invalid params");
        if (!free(event, unit, start).length) return error(rpc.id, -32000, "Selected time start is not available");
        const held: Held = { id: String(next++), event, unit, start, end: start + Number(EVENTS[event].duration) * 60_000, confirmed: true, hash: md5(randomBytes(8).toString("hex")), email: client.email };
        bookings.set(held.id, held);
        void f;
        if (loseNext) {
          loseNext = false;
          throw new TypeError("connection reset");
        }
        return answer(rpc.id, { require_confirm: false, bookings: [shown(held)] });
      }
      case "getBookingDetails": {
        const held = bookings.get(String(a));
        if (!held) return error(rpc.id, -32080, "Appointment couldn't be found");
        if (b !== md5(`${held.id}${held.hash}${SECRET}`)) return error(rpc.id, -32085, "Signature error");
        return answer(rpc.id, { ...shown(held), ...(opts.approve ? { approve_status: held.confirmed ? "new" : "cancelled" } : {}) });
      }
      case "rescheduleBook": {
        const held = bookings.get(String(a));
        if (!held) return error(rpc.id, -32080, "Appointment couldn't be found");
        if (b !== md5(`${held.id}${held.hash}${SECRET}`)) return error(rpc.id, -32085, "Signature error");
        const start = fromCompany(String(c), String(d));
        if (!free(held.event, held.unit, start, held.id).length) return answer(rpc.id, null);
        held.start = start;
        held.end = fromCompany(String(e2), String(f));
        return answer(rpc.id, shown(held));
      }
      default:
        return error(rpc.id, -32601, "Method not found");
    }
  };

  return { fetch, calls, bookings, revoke: (key: string) => keys.delete(key), lose: () => (loseNext = true), expireTokens: () => tokens.clear() };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeSystem>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeSystem({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "simplybook", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects the business and answers its connection token. */
  const connect = async (fields: Record<string, string> = FIELDS) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
