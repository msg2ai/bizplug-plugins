/**
 * A stand-in for Starter Calendar that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, addDays, createCaller, localParts, zonedToUtc, type Env, type FetchLike, type Kv } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

/** Thursday 2027-03-25, 11:00 in Brussels (UTC+1); the clocks go forward on Sunday the 28th. */
export const NOW = Date.parse("2027-03-25T10:00:00Z");
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields BizPlug sends for this stand-in's account. */
export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels", language: "nl" };
/** Monday 2027-03-29, 09:00 in Brussels, now on summer time (UTC+2). */
export const MONDAY_9 = "2027-03-29T07:00:00Z";

const ZONE = "Europe/Brussels";
/** Monday to Friday, 09:00 to 12:00 and 13:00 to 17:00. */
const HOURS = ["mon", "tue", "wed", "thu", "fri"].flatMap((day) => [{ day, open: "09:00", close: "12:00" }, { day, open: "13:00", close: "17:00" }]);
const SERVICES = [
  { id: "cleaning", name: "Check-up and cleaning", minutes: 45, price: 65, description: "Exam, <b>scale</b> and polish.", online: true },
  { id: "consult", name: "Implant consultation", minutes: 30, price: null, online: true, confirm: true },
  { id: "whitening", name: "Whitening", minutes: 60, price: 250, online: true, page: "https://studio.example/book/whitening" },
  { id: "emergency", name: "Emergency visit", minutes: 30, price: null, online: false },
];
/** Times start every half hour, at least an hour from now. */
const STEP_MS = 30 * 60_000;
const LEAD_MS = 60 * 60_000;

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, unknown>; key: string };
type Held = { id: string; service: string; start: number; end: number; status: string; ref: string };

/** `on` may answer any call itself (an error, another shape); `lose` makes the next creation happen with its answer lost. */
export function fakeSystem(opts: { now?: () => number; on?: (c: Call) => Response | undefined } = {}) {
  const now = opts.now ?? (() => NOW);
  const keys = new Set([KEY]);
  const calls: Call[] = [];
  const appointments = new Map<string, Held>();
  let next = 501;
  let loseNext = false;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);
  const shown = (a: Held) => ({ id: a.id, service: a.service, start: new Date(a.start).toISOString(), end: new Date(a.end).toISOString(), status: a.status });
  const busy = (start: number, end: number, except?: string) => [...appointments.values()].some((a) => a.id !== except && (a.status === "pending" || a.status === "confirmed") && a.start < end && start < a.end);

  /** Every open start time of a service from `from` to `to`, read from the weekly hours in the business's zone. */
  function open(service: (typeof SERVICES)[number], from: number, to: number, except?: string): number[] {
    const out: number[] = [];
    const length = service.minutes * 60_000;
    for (let day = localParts(from, ZONE).date; zonedToUtc(day, 0, ZONE) < to; day = addDays(day, 1)) {
      const weekday = localParts(zonedToUtc(day, 12 * 60, ZONE), ZONE).day;
      for (const h of HOURS.filter((x) => x.day === weekday)) {
        const close = zonedToUtc(day, Number(h.close.slice(0, 2)) * 60, ZONE);
        for (let t = zonedToUtc(day, Number(h.open.slice(0, 2)) * 60, ZONE); t + length <= close; t += STEP_MS)
          if (t >= from && t < to && t >= now() + LEAD_MS && !busy(t, t + length, except)) out.push(t);
      }
    }
    return out;
  }

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) throw new TypeError(`The stand-in was asked for another address: ${u.origin}`);
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/business") return ok({ id: "studio-1", name: "Studio Dental Gent", timezone: ZONE, currency: "EUR", hours: HOURS });
    if (p === "/v1/services") return ok(SERVICES);

    const times = /^\/v1\/services\/([^/]+)\/times$/.exec(p);
    if (times) {
      const service = SERVICES.find((s) => s.id === decodeURIComponent(times[1]));
      const from = Date.parse(u.searchParams.get("from") ?? "");
      const to = Date.parse(u.searchParams.get("to") ?? "");
      if (!service) return no(404, "No such service.");
      if (Number.isNaN(from) || Number.isNaN(to)) return no(422, "from and to are date-times.");
      return ok(service.online ? open(service, from, to).map((t) => new Date(t).toISOString()) : []);
    }

    if (p === "/v1/appointments" && init.method === "POST") {
      const b = call.body ?? {};
      const before = [...appointments.values()].find((a) => a.ref === b.ref);
      if (before) return ok(shown(before));
      const service = SERVICES.find((s) => s.id === b.service && s.online);
      const start = Date.parse(String(b.start));
      if (!service || Number.isNaN(start) || !b.name || !b.email || !b.ref) return no(422, "service, start, name, email and ref are required.");
      if (!open(service, start, start + 1).includes(start)) return no(409, "This time is taken.");
      const a: Held = { id: `A${next++}`, service: service.id, start, end: start + service.minutes * 60_000, status: service.confirm ? "pending" : "confirmed", ref: String(b.ref) };
      appointments.set(a.id, a);
      if (loseNext) {
        loseNext = false;
        throw new TypeError("connection reset");
      }
      return ok(shown(a), 201);
    }
    const one = /^\/v1\/appointments\/([^/]+)(\/move)?$/.exec(p);
    const a = one ? appointments.get(decodeURIComponent(one[1])) : undefined;
    if (!a) return no(404, "Not found.");
    if (one![2] && init.method === "POST") {
      const start = Date.parse(String(call.body?.start));
      const service = SERVICES.find((s) => s.id === a.service)!;
      if (a.start <= now() || Number.isNaN(start) || !open(service, start, start + 1, a.id).includes(start)) return no(409, "This time cannot be had.");
      Object.assign(a, { start, end: start + service.minutes * 60_000 });
      return ok(shown(a));
    }
    if (init.method === "GET") return ok(shown(a));
    if (init.method === "DELETE") {
      if (a.start <= now()) return no(409, "It has started.");
      a.status = "cancelled";
      return ok(shown(a));
    }
    return no(404, "No such call.");
  };

  return { fetch, calls, appointments, revoke: (key: string) => keys.delete(key), lose: () => (loseNext = true) };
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
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects the business and answers its connection token. */
  const connect = async () => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
