/**
 * A stand-in for Starter Tours that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your booking system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, isoSeconds, zonedTime, type Env, type FetchLike, type Kv } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 13:00 in Rome
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields the demo and a conformance run use. */
export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+39 333 1234567" };
/** Friday's 09:30 boat tour (08:30 UTC) for two adults and a child, with lunch for three: 2 × 45 + 22.50 + 3 × 18. */
export const TOUR = { product: "harbour", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: [{ category: "adult", quantity: 2 }, { category: "child", quantity: 1 }], extras: [{ id: "lunch", quantity: 3 }] };
export const TOUR_TOTAL = 16650;

const ZONE = "Europe/Rome";
const TOURS = [
  {
    id: "harbour", name: "Harbour boat tour", description: "<p>Three hours along the <b>coast</b></p>", duration_minutes: 180, meeting_point: "Pier 3, Amalfi harbour",
    start_times: ["09:30", "14:00"], instant_confirmation: true, max_group: 12, free_cancellation_hours: 24,
    ticket_types: [{ id: "adult", name: "Adult", price: 45, min_age: 18 }, { id: "child", name: "Child", price: 22.5, min_age: 4, max_age: 17 }],
    extras: [{ id: "lunch", name: "Lunch on board", price: 18, per: "person" }],
  },
  // Sold for the whole day, no limit on places, and the business confirms each booking itself.
  { id: "museum", name: "Paper museum day pass", start_times: [], instant_confirmation: false, ticket_types: [{ id: "adult", name: "Adult", price: 12 }, { id: "student", name: "Student", price: 8 }], extras: [] },
];
const SEATS = 12;

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, any>; key: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Made = { id: string; reference: string; external_ref: string; tour: string; date: string; time: string | null; people: number; total: number; status: string; updated_at: string };

/** `on` may answer any call itself (an error, a slow answer, another shape); `keys` are the API keys it knows. */
export function fakeSystem(opts: { now?: () => number; keys?: string[]; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const bookings = new Map<string, Made>();
  let next = 1001;
  const ok = (body: unknown, status = 200) => Response.json(body, { status });
  const no = (status: number, error: string) => ok({ error }, status);
  const taken = (tour: string, date: string, time: string | null) => [...bookings.values()].filter((b) => b.tour === tour && b.date === date && b.time === time && b.status !== "cancelled").reduce((n, b) => n + b.people, 0);
  /** Mondays the boat stays in; Saturdays an adult pays 50. */
  const departure = (t: (typeof TOURS)[number], day: number, time: string | null) => {
    const weekday = new Date(day * DAY_MS).getUTCDay();
    const left = time ? SEATS - taken(t.id, isoDay(day), time) : null;
    const status = time && weekday === 1 ? "closed" : left === 0 ? "sold_out" : "open";
    return { date: isoDay(day), time, status, seats_left: left, prices: Object.fromEntries(t.ticket_types.map((x) => [x.id, x.id === "adult" && time && weekday === 6 ? 50 : x.price])) };
  };
  const shown = (b: Made, more: object = {}) => ({ id: b.id, reference: b.reference, status: b.status, tour: b.tour, date: b.date, time: b.time, people: b.people, updated_at: b.updated_at, ...more });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/company") return ok({ id: "c-77", name: "Amalfi Boats", currency: "EUR", timezone: ZONE, phone: "+39 089 000000", website: "https://amalfiboats.example" });
    if (p === "/v1/tours") return ok(TOURS);

    const deps = /^\/v1\/tours\/([^/]+)\/departures$/.exec(p);
    if (deps) {
      const t = TOURS.find((x) => x.id === decodeURIComponent(deps[1]));
      const from = dayNumber(u.searchParams.get("from"));
      const to = dayNumber(u.searchParams.get("to"));
      if (!t) return no(404, "No such tour.");
      if (Number.isNaN(from) || Number.isNaN(to)) return no(422, "from and to are dates.");
      const out = [];
      for (let d = from; d <= to; d++) for (const time of t.start_times.length ? t.start_times : [null]) out.push(departure(t, d, time));
      return ok(out);
    }

    if (p === "/v1/bookings" && init.method === "GET") return ok([...bookings.values()].filter((b) => b.external_ref === u.searchParams.get("external_ref")).map((b) => shown(b)));
    if (p === "/v1/bookings" && init.method === "POST") {
      const b = call.body ?? {};
      const t = TOURS.find((x) => x.id === b.tour);
      if (!t || Number.isNaN(dayNumber(b.date)) || !Array.isArray(b.tickets) || !b.contact?.email) return no(422, "A tour, a date, tickets and a contact are required.");
      const d = departure(t, dayNumber(b.date), b.time ?? null);
      const people = b.tickets.reduce((n: number, x: { quantity: number }) => n + x.quantity, 0);
      if (d.status !== "open" || (d.seats_left !== null && d.seats_left < people)) return no(409, "Not enough seats.");
      const cents = (v: unknown) => Math.round(Number(v) * 100);
      const total = b.tickets.reduce((n: number, x: { type: string; quantity: number }) => n + cents(d.prices[x.type]) * x.quantity, 0) + (b.extras ?? []).reduce((n: number, x: { id: string; quantity: number }) => n + cents(t.extras.find((e) => e.id === x.id)?.price) * x.quantity, 0);
      if (total !== cents(b.total)) return no(422, "The price is not the one sent.");
      const made: Made = { id: `B${next}`, reference: `ST-${next++}`, external_ref: String(b.external_ref ?? ""), tour: t.id, date: b.date, time: b.time ?? null, people, total, status: t.instant_confirmation ? "confirmed" : "pending", updated_at: isoSeconds(now()) };
      bookings.set(made.id, made);
      return ok(shown(made), 201);
    }
    const one = /^\/v1\/bookings\/([^/]+)(\/cancel)?$/.exec(p);
    const b = one ? bookings.get(decodeURIComponent(one[1])) : undefined;
    if (!b) return no(404, "No such booking.");
    if (!one![2]) return ok(shown(b));
    const t = TOURS.find((x) => x.id === b.tour)!;
    const refund = t.free_cancellation_hours ? { refund: b.total / 100 } : {};
    if (b.status === "cancelled") return ok(shown(b, refund));
    const start = b.time ? zonedTime(b.date, b.time, ZONE) : zonedTime(b.date, "00:00", ZONE);
    if (t.free_cancellation_hours && start - now() < t.free_cancellation_hours * 3600_000) return no(409, "Past the cancellation cut-off.");
    Object.assign(b, { status: "cancelled", updated_at: isoSeconds(now()) });
    return ok(shown(b, refund));
  };

  return { fetch, calls, bookings, revoke: (key: string) => keys.delete(key), to: (part: string) => calls.filter((c) => c.path.includes(part)) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. Instances given the same ones are one deployment. */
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
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, memory, time, bizplug, connect };
}
