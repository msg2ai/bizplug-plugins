/**
 * A stand-in for Starter Rentals that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your booking system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, cheapestRate, createCaller, freeWindows, isoSeconds, type Env, type FetchLike, type Kv, type RateUnit } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields a business enters: the demo and a conformance run use these. */
export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+31 6 1234 5678" };

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, unknown>; key: string };
export type Held = { id: string; status: string; item: string; from: string; to: string; quantity: number; reference: string; updated_at: string };

// Amounts in cents here; the API answers decimals (4.5, 15), as many booking systems do.
type ItemRow = { id: string; name: string; kind: "rental" | "addon"; type?: string; description?: string; stock: number; hourly?: number; daily?: number; deposit?: number; price?: number };
const ITEMS: ItemRow[] = [
  { id: "city-bike", name: "City bike", kind: "rental", type: "equipment", description: "Three gears, a basket and a lock.", stock: 10, hourly: 450, daily: 1500, deposit: 5000 },
  { id: "cargo-bike", name: "Cargo bike", kind: "rental", type: "equipment", description: "<p>Room for two children <b>and</b> the shopping.</p>", stock: 1, hourly: 900, daily: 3500, deposit: 10000 },
  { id: "meeting-room", name: "Meeting room", kind: "rental", type: "meeting_room", description: "Eight seats and a screen.", stock: 1, hourly: 2500 },
  { id: "helmet", name: "Helmet", kind: "addon", stock: 20, price: 250 },
  { id: "child-seat", name: "Child seat", kind: "addon", stock: 4, price: 500 },
];
const BRANCHES = [
  { id: "centraal", name: "Amsterdam Centraal", address: "Stationsplein 1", city: "Amsterdam", postal_code: "1012 AB", country: "NL" },
  { id: "zuid", name: "Amsterdam Zuid", city: "Amsterdam", country: "NL" },
];

/** `on` may answer any call itself (an error, a slow answer, another shape); `keys` are the API keys it knows. */
export function fakeSystem(opts: { now?: () => number; keys?: string[]; currency?: string; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const bookings = new Map<string, Held>();
  let next = 1001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);
  const live = (b: Held) => ["option", "confirmed", "out"].includes(b.status);
  /** How many of an item are free throughout [from, to): its stock less the most booked at any moment in it. */
  function freeOf(item: ItemRow, from: number, to: number) {
    const mine = [...bookings.values()].filter((b) => live(b) && b.item === item.id && Date.parse(b.from) < to && from < Date.parse(b.to));
    const points = [from, ...mine.map((b) => Date.parse(b.from)).filter((t) => t > from && t < to)];
    const used = (t: number) => mine.filter((b) => Date.parse(b.from) <= t && t < Date.parse(b.to)).reduce((n, b) => n + b.quantity, 0);
    return item.stock - Math.max(0, ...points.map(used));
  }
  /** When at least `quantity` are free inside [from, to). */
  function openOf(item: ItemRow, from: number, to: number, quantity: number) {
    const edges = [...new Set([from, to, ...[...bookings.values()].flatMap((b) => [Date.parse(b.from), Date.parse(b.to)]).filter((t) => t > from && t < to)])].sort((a, b) => a - b);
    const busy: [number, number][] = [];
    for (let i = 0; i + 1 < edges.length; i++) if (freeOf(item, edges[i], edges[i + 1]) < quantity) busy.push([edges[i], edges[i + 1]]);
    return freeWindows(from, to, busy).map(([s, e]) => ({ from: isoSeconds(s), to: isoSeconds(e) }));
  }
  const shown = ({ id, status, item, from, to, updated_at }: Held) => ({ id, status, item, from, to, updated_at });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    const q = u.searchParams;
    if (p === "/v1/shop") return ok({ name: "Velo & Co", currency: opts.currency ?? "EUR", timezone: "Europe/Amsterdam", prices_include_tax: true, notice_minutes: 60 });
    if (p === "/v1/branches") return ok(BRANCHES);
    if (p === "/v1/items") return ok(ITEMS.map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, ["hourly", "daily", "deposit", "price"].includes(k) ? (v as number) / 100 : v]))));

    if (p === "/v1/availability") {
      const [from, to, quantity] = [Date.parse(q.get("from") ?? ""), Date.parse(q.get("to") ?? ""), Number(q.get("quantity") ?? 1)];
      if (Number.isNaN(from) || Number.isNaN(to) || !BRANCHES.some((b) => b.id === q.get("branch"))) return no(422, "from, to and branch are required.");
      return ok(ITEMS.filter((x) => x.kind === "rental" && (!q.get("item") || x.id === q.get("item"))).map((x) => ({ item: x.id, free: freeOf(x, from, to), open: openOf(x, from, to, quantity) })));
    }

    if (p === "/v1/quotes" && init.method === "POST") {
      const b = call.body ?? {};
      const item = ITEMS.find((x) => x.id === b.item && x.kind === "rental");
      const [from, to, quantity] = [Date.parse(String(b.from)), Date.parse(String(b.to)), Number(b.quantity ?? 1)];
      if (!item || Number.isNaN(from) || Number.isNaN(to)) return no(422, "An item and times are required.");
      if (freeOf(item, from, to) < quantity) return ok({ available: false, reason: "booked" });
      // The cheapest of its rates: 3 hours of a bike at 4.50 rather than a day at 15.00.
      const rates: { unit: RateUnit; price: number }[] = [...(item.hourly ? [{ unit: "hour" as const, price: item.hourly }] : []), ...(item.daily ? [{ unit: "day" as const, price: item.daily }] : [])];
      const best = cheapestRate(rates, to - from)!;
      const lines: { item: string; label: string; quantity: number; unit: string; units: number; unit_price: number; total: number }[] = [{ item: item.id, label: `${item.name}, ${best.units} ${best.unit}${best.units === 1 ? "" : "s"}`, quantity, unit: best.unit, units: best.units, unit_price: best.unit_price / 100, total: (best.total * quantity) / 100 }];
      for (const e of (b.extras ?? []) as { item: string; quantity: number }[]) {
        const addon = ITEMS.find((x) => x.id === e.item && x.kind === "addon");
        if (!addon) return ok({ available: false, reason: "unknown_extra" });
        lines.push({ item: addon.id, label: addon.name, quantity: e.quantity, unit: "rental", units: 1, unit_price: (addon.price ?? 0) / 100, total: ((addon.price ?? 0) * e.quantity) / 100 });
      }
      return ok({ available: true, total: lines.reduce((n, l) => n + Math.round(l.total * 100), 0) / 100, lines });
    }

    if (p === "/v1/bookings" && init.method === "GET") return ok([...bookings.values()].filter((b) => b.reference === q.get("reference")).map(shown));
    if (p === "/v1/bookings" && init.method === "POST") {
      const b = call.body ?? {};
      const item = ITEMS.find((x) => x.id === b.item && x.kind === "rental");
      const [from, to, quantity] = [Date.parse(String(b.from)), Date.parse(String(b.to)), Number(b.quantity ?? 1)];
      if (!item || Number.isNaN(from) || Number.isNaN(to) || !["option", "confirmed"].includes(String(b.status))) return no(422, "An item, times and a status are required.");
      if (freeOf(item, from, to) < quantity) return no(409, "No longer free.");
      const held: Held = { id: `B${next++}`, status: String(b.status), item: item.id, from: isoSeconds(from), to: isoSeconds(to), quantity, reference: String(b.reference ?? ""), updated_at: isoSeconds(now()) };
      bookings.set(held.id, held);
      return ok(shown(held), 201);
    }
    const one = /^\/v1\/bookings\/([^/]+)(\/cancel)?$/.exec(p);
    const held = one ? bookings.get(decodeURIComponent(one[1])) : undefined;
    if (one && !held) return no(404, "No such booking.");
    if (held && one![2] && init.method === "POST") {
      if (held.status === "out" || held.status === "returned") return no(409, "Picked up already.");
      if (held.status !== "declined") Object.assign(held, { status: "cancelled", updated_at: isoSeconds(now()) });
      return ok(shown(held));
    }
    if (held && init.method === "GET") return ok(shown(held));
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, bookings, revoke: (key: string) => keys.delete(key) };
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
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async () => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, memory, time, bizplug, connect };
}
