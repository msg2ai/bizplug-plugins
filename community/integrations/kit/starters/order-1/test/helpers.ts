/**
 * A stand-in for Starter Shop that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your shop system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, isoSeconds, type Env, type FetchLike, type Kv } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

/** A Monday, 12:00 in Lisbon. */
export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields the demo and a conformance run use. */
export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+351 912 345 678" };
const IMG = "https://cdn.shop.example/img";

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, any>; key: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Held = { id: string; status: string; total: string; reserved_until?: string; updated_at: string; taken: [string, number][]; paid?: string };

/** The shop's products, as its API writes them: decimals, `stock: null` when not counted. */
export function products(): any[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const v = (id: string, title: string, price: string, stock: number | null, options: Record<string, string>, more = {}) => ({ id, title, price, sku: `LB-${id}`, stock, options, ...more });
  return [
    {
      id: "101", title: "Linen blazer", description: "Unlined, <b>washed</b> linen.", collection_ids: ["jackets"], images: [`${IMG}/blazer.jpg`, "http://insecure.example/x.jpg"], active: true, price: "129.00", stock: null,
      variants: [
        v("101-bm", "Black / M", "129.00", 3, { Colour: "Black", Size: "M" }, { image: `${IMG}/blazer-black.jpg` }),
        v("101-bl", "Black / L", "139.00", 0, { Colour: "Black", Size: "L" }),
        v("101-nm", "Navy / M", "129.00", null, { Colour: "Navy", Size: "M" }),
      ],
      add_ons: [],
    },
    { id: "102", title: "Canvas tote", collection_ids: ["bags"], images: [`${IMG}/tote.jpg`], active: true, price: "24.50", stock: null, variants: [], add_ons: [{ id: "wrap", name: "Gift wrap", price: "3.00" }] },
    { id: "103", title: "Linen socks", collection_ids: [], images: [], active: true, price: "9.00", sku: "SOCK-1", stock: 5, variants: [], add_ons: [] },
    { id: "104", title: "Spring preview", collection_ids: ["jackets"], images: [], active: false, price: "99.00", stock: null, variants: [], add_ons: [] },
    { id: "105", title: "Scented candle", collection_ids: ["home"], images: [], active: true, price: "12.345", stock: null, variants: [], add_ons: [] },
  ];
}

/** `on` may answer any call itself (an error, another shape); `keys` are the API keys it knows. */
export function fakeSystem(opts: { now?: () => number; keys?: string[]; products?: any[]; includeTax?: boolean; on?: (c: Call) => Response | undefined } = {}) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const catalog = opts.products ?? products();
  const calls: Call[] = [];
  const orders = new Map<string, Held>();
  let next = 5001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);
  const cents = (d: string) => Math.round(Number(d) * 100);
  const shown = (o: Held) => ({ id: o.id, status: o.status, total: o.total, updated_at: o.updated_at, ...(o.reserved_until ? { reserved_until: o.reserved_until } : {}) });
  /** A reservation that ran out gives its stock back, as the shop system does. */
  const expire = (o: Held) => {
    if (o.status === "reserved" && Date.parse(o.reserved_until!) <= now()) giveBack(o, "cancelled");
  };
  const giveBack = (o: Held, status: string) => {
    for (const [ref, n] of o.taken) {
      const [pid, vid] = ref.split("/");
      const p = catalog.find((x) => x.id === pid);
      const target = vid ? p?.variants.find((x: { id: string }) => x.id === vid) : p;
      if (target && target.stock !== null) target.stock += n;
    }
    o.taken = [];
    o.status = status;
    o.updated_at = isoSeconds(now());
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/shop") return ok({ id: "lisbon-1", name: "Linen & Thread", currency: "EUR", timezone: "Europe/Lisbon", prices_include_tax: opts.includeTax ?? true, address: { line1: "Rua Augusta 10", city: "Lisboa", postal_code: "1100-053", country: "PT" }, phone: "+351 21 000 0000" });
    if (p === "/v1/collections") return ok([{ id: "jackets", title: "Jackets" }, { id: "bags", title: "Bags" }, { id: "home", title: "Home" }, { id: "sale", title: "Sale" }]);
    if (p === "/v1/products") {
      const words = (u.searchParams.get("search") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const collection = u.searchParams.get("collection");
      const page = Number(u.searchParams.get("page") ?? "1");
      const found = catalog.filter((x) => (!collection || x.collection_ids.includes(collection)) && words.every((w) => `${x.title} ${x.description ?? ""}`.toLowerCase().includes(w)));
      return ok({ products: found.slice((page - 1) * 100, page * 100), next_page: found.length > page * 100 ? page + 1 : null });
    }
    const product = /^\/v1\/products\/([^/]+)$/.exec(p);
    if (product) {
      const found = catalog.find((x) => x.id === decodeURIComponent(product[1]));
      return found ? ok(found) : no(404, "No such product.");
    }

    if (p === "/v1/orders" && init.method === "POST") {
      const b = call.body ?? {};
      let total = 0;
      const taken: [string, number][] = [];
      for (const l of b.lines ?? []) {
        const pr = catalog.find((x) => x.id === l.product_id);
        const target = l.variant_id ? pr?.variants.find((x: { id: string }) => x.id === l.variant_id) : pr;
        if (!target) return no(422, "No such product.");
        if (target.stock !== null && target.stock < l.quantity) return no(409, "Not enough stock.");
        const addOns = (l.add_on_ids ?? []).map((id: string) => cents(pr.add_ons.find((a: { id: string }) => a.id === id)?.price ?? "0"));
        total += (cents(target.price) + addOns.reduce((s: number, x: number) => s + x, 0)) * l.quantity;
        taken.push([`${l.product_id}/${l.variant_id ?? ""}`, l.quantity]);
      }
      for (const [ref, n] of taken) {
        const [pid, vid] = ref.split("/");
        const pr = catalog.find((x) => x.id === pid);
        const target = vid ? pr.variants.find((x: { id: string }) => x.id === vid) : pr;
        if (target.stock !== null) target.stock -= n;
      }
      const reserved = b.status === "reserved";
      const o: Held = { id: `O${next++}`, status: reserved ? "reserved" : "pending", total: (total / 100).toFixed(2), updated_at: isoSeconds(now()), taken, ...(reserved ? { reserved_until: isoSeconds(now() + Number(b.reserve_minutes ?? 30) * 60_000) } : {}) };
      orders.set(o.id, o);
      return ok(shown(o), 201);
    }
    const one = /^\/v1\/orders\/([^/]+)(\/pay)?$/.exec(p);
    const o = one ? orders.get(decodeURIComponent(one[1])) : undefined;
    if (one && !o) return no(404, "No such order.");
    if (o) expire(o);
    if (o && one![2] && init.method === "POST") {
      if (o.status === "reserved") Object.assign(o, { status: "paid", paid: String(call.body?.reference ?? ""), updated_at: isoSeconds(now()) });
      return o.status === "paid" ? ok(shown(o)) : no(409, "The reservation is over.");
    }
    if (o && init.method === "GET") return ok(shown(o));
    if (o && init.method === "DELETE") {
      if (!["pending", "reserved", "cancelled"].includes(o.status)) return no(409, "Accepted or paid orders are cancelled in Starter Shop.");
      if (o.status !== "cancelled") giveBack(o, "cancelled");
      return ok(shown(o));
    }
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`, with `method` when given. */
  const to = (part: string, method?: string) => calls.filter((c) => c.path.includes(part) && (!method || c.method === method));
  return { fetch, calls, to, orders, catalog, revoke: (key: string) => keys.delete(key) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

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
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
