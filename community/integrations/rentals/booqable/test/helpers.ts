/**
 * A stand-in for Booqable's API v4, answering with the documented JSON:API shapes (https://developers.booqable.com:
 * companies/current, settings/current, locations, products, inventory_availabilities, item_prices, customers, orders,
 * order_fulfillments, order_status_transitions, notes). Like the real one it keeps rental times as the company's
 * wall-clock time with a Z, counts only `reserved` and `started` orders against stock (a `draft` does not influence
 * availability), answers 422 `items_not_available` when reserving would make a shortage, and refuses what the docs mark
 * required. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createCaller, MemoryKv, type Env, type Kv } from "../../../kit/src/index.ts";
import { createBooqable } from "../src/rental.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 13:00 in Amsterdam
export const SLUG = "canal-hire";
export const API = `https://${SLUG}.booqable.com/api/4`;
export const TOKEN = "bq-access-token-canal-hire";
export const BASE = "https://adapters.example";
export const FIELDS = { company_slug: SLUG, api_token: TOKEN };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+31 6 1234 5678" };

/** Product ids, as Booqable gives them (UUIDs). */
export const P = {
  bike: "6a8292cc-4002-4f8e-8da2-1e182dbacc08",
  ebike: "6ac6ad52-9587-4088-8fd8-af88a9295a8e",
  room: "0b2f6a3e-6c58-4a77-9a1e-3f1f6a1c2d01",
  desk: "1c3e7b4f-7d69-4b88-8b2f-4a2a7b2d3e02",
  van: "2d4f8c5a-8e7a-4c99-9c3a-5b3b8c3e4f03",
  old: "3e5a9d6b-9f8b-4daa-ad4b-6c4c9d4f5a04",
  hidden: "4f6bae7c-a09c-4ebb-be5c-7d5dae5a6b05",
  helmet: "5a7cbf8d-b1ad-4fcc-8f6d-8e6ebf6b7c06",
  lock: "6b8dc09e-c2be-4add-907e-9f7fc07c8d07",
  catering: "7c9ed1af-d3cf-4bee-a18f-a08ad18d9e08",
} as const;
export const L = { centraal: "e27b9b57-dc61-4fd7-8605-c0e7e763d985", zuid: "bf398e27-c89a-40f3-8746-fb58f4c37035", warehouse: "98400282-2c37-44df-8002-831789622118" } as const;

/** A product as the stand-in holds it: the documented fields the fixtures set. */
type Fx = { id: string; [field: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const product = (id: string, a: Record<string, unknown>): Fx => ({ id, archived: false, show_in_store: true, product_type: "rental", tracking_type: "bulk", price_type: "simple", price_period: "day", deposit_in_cents: 0, photo_url: null, description: null, tag_list: [], variation_values: [], product_group_id: randomUUID(), ...a });

export function fixtures() {
  return {
    company: { id: "c0ffee00-0000-4000-8000-000000000001", name: "Canal Hire Amsterdam", slug: SLUG, currency: "EUR", default_timezone: "Europe/Amsterdam", country_code: "NL" },
    settings: { id: "5e771465-0000-4000-8000-000000000002", currency: { name: "EUR", precision: 2 }, defaults: { timezone: "Europe/Amsterdam", timezone_offset: 60 }, pricing: { enabled: true, tax_strategy: "inclusive", deposit_type: "none" }, orders: { use_times: true } },
    locations: [
      { id: L.centraal, name: "Amsterdam Centraal", archived: false, location_type: "rental", pickup_enabled: true, address_line_1: "Stationsplein 1", city: "Amsterdam", zipcode: "1012 AB", country: "NL" },
      { id: L.zuid, name: "Amsterdam Zuid", archived: false, location_type: "rental", pickup_enabled: true, address_line_1: "Zuidplein 10", city: "Amsterdam", zipcode: "1077 XV", country: "Netherlands" },
      { id: L.warehouse, name: "Warehouse", archived: false, location_type: "internal", pickup_enabled: false },
    ],
    products: [
      product(P.bike, { name: "City bike", description: "<p>Dutch city bike with <b>3 gears</b>.</p>", base_price_in_cents: 1500, deposit_in_cents: 5000, photo_url: "https://cdn.booqable.example/bike.jpg" }),
      product(P.ebike, { name: "E-bike", base_price_in_cents: 3500, photo_url: "http://insecure.example/ebike.jpg" }),
      product(P.room, { name: "Canal meeting room", tracking_type: "trackable", price_period: "hour", base_price_in_cents: 2500, tag_list: ["Meeting-Room"], excerpt: "Eight seats, screen, canal view." }),
      product(P.desk, { name: "Hot desk day pass", price_type: "fixed", price_period: null, base_price_in_cents: 2000, tag_list: ["desk"] }),
      product(P.van, { name: "Cargo van", price_type: "structure", price_period: "day", base_price_in_cents: 6000, deposit_in_cents: 30000, tag_list: ["vehicle"] }),
      product(P.old, { name: "Old tandem", archived: true, base_price_in_cents: 2000 }),
      product(P.hidden, { name: "Staff bike", show_in_store: false, base_price_in_cents: 0 }),
      product(P.helmet, { name: "Helmet", product_type: "service", price_period: "day", base_price_in_cents: 250 }),
      product(P.lock, { name: "Extra lock", product_type: "sales_item", tracking_type: "none", price_type: "fixed", price_period: null, base_price_in_cents: 900 }),
      product(P.catering, { name: "Catering", product_type: "service", tracking_type: "none", price_type: "none", price_period: null, base_price_in_cents: null }),
    ],
    /** Units per location (the stand-in's stock counts). */
    stock: {
      [L.centraal]: { [P.bike]: 4, [P.ebike]: 1, [P.room]: 1, [P.desk]: 10, [P.van]: 1, [P.helmet]: 10 },
      [L.zuid]: { [P.bike]: 2, [P.ebike]: 0, [P.room]: 0, [P.desk]: 0, [P.van]: 0, [P.helmet]: 2 },
    } as Record<string, Record<string, number>>,
  };
}

const PERIOD_S: Record<string, number> = { minute: 60, hour: 3600, day: 86_400, week: 604_800, month: 2_592_000 };
/** A wall-clock rental time as Booqable takes it (`...Z`, `...+00:00`, or `YYYY-MM-DD HH:MM:SS`): ms on the wall clock, NaN otherwise. */
const wallMs = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/.test(v) ? Date.parse(`${v.slice(0, 19).replace(" ", "T")}Z`) : NaN);
const out = (ms: number) => new Date(ms).toISOString().replace("Z", "000+00:00");

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Fault = { status: number; times: number; match: (c: Call) => boolean; body?: unknown };
type Order = { id: string; status: string; starts_at: string; stops_at: string; customer_id: string | null; start_location_id: string; stop_location_id: string; tag_list: string[]; lines: { product_id: string; quantity: number }[]; number: number | null; updated_at: string; [k: string]: unknown };

/** The stand-in. `state` is what it holds (orders, customers, notes); `calls` every request; `fail` makes the next matching calls fail. */
export function fakeBooqable(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, orders: new Map<string, Order>(), customers: new Map<string, { id: string; name: string; email: string }>(), notes: [] as { owner_id: string; owner_type: string; body: string }[], tokens: new Set([TOKEN]) };
  let numbers = 1000;
  const answer = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const res = (type: string, { id, ...attributes }: { id: string; [k: string]: unknown }) => ({ id, type, attributes, relationships: {} });
  const page = (type: string, rows: { id: string }[], q: Record<string, string>) => {
    const size = Number(q["page[size]"] ?? 25);
    const n = Number(q["page[number]"] ?? 1);
    return { data: rows.slice((n - 1) * size, n * size).map((r) => res(type, r)), meta: {} };
  };
  const invalid = (code: string, detail: string, meta: unknown = {}) => answer(422, { errors: [{ code, status: "422", title: code, detail, meta }] });
  const productOf = (id: string) => f.products.find((p) => p.id === id);
  const orderOut = ({ lines, ...o }: Order) => ({ ...o, item_count: lines.reduce((n, l) => n + l.quantity, 0), starts_at: out(wallMs(o.starts_at)), stops_at: out(wallMs(o.stops_at)) });

  /** Units of a product free over [from, till) at a location: stock less what reserved or started orders hold. */
  function free(productId: string, location: string, from: number, till: number, except?: string): number {
    const stock = f.stock[location]?.[productId] ?? 0;
    let held = 0;
    for (const o of state.orders.values()) {
      if (o.id === except || !["reserved", "started"].includes(o.status) || o.start_location_id !== location) continue;
      if (!(wallMs(o.starts_at) < till && from < wallMs(o.stops_at))) continue;
      held += o.lines.filter((l) => l.product_id === productId).reduce((n, l) => n + l.quantity, 0);
    }
    return stock - held;
  }

  function shortages(o: Order) {
    const need = new Map<string, number>();
    for (const l of o.lines) need.set(l.product_id, (need.get(l.product_id) ?? 0) + l.quantity);
    return [...need].filter(([id]) => productOf(id)?.tracking_type !== "none").map(([id, n]) => ({ id, n, left: free(id, o.start_location_id, wallMs(o.starts_at), wallMs(o.stops_at), o.id) })).filter((x) => x.left < x.n).map((x) => ({ reason: "shortage", item_id: x.id, stock_count: f.stock[o.start_location_id]?.[x.id] ?? 0, needed: x.n, shortage: x.n - x.left, orders: [], downtimes: [] }));
  }

  function price(p: ReturnType<typeof productOf>, from: number, till: number) {
    if (!p) return null;
    const seconds = Math.max(0, (till - from) / 1000);
    if (p.price_type === "none" || p.base_price_in_cents == null) return { price_each_in_cents: null, charge_label: null, charge_length: null };
    if (p.price_type === "fixed") return { price_each_in_cents: p.base_price_in_cents, charge_label: null, charge_length: seconds };
    const period = PERIOD_S[String(p.price_period ?? "day")];
    const units = Math.max(1, Math.ceil(seconds / period));
    const label = `${units} ${p.price_period}${units === 1 ? "" : "s"}`;
    // A price structure: the first period at the base price, each further one at 5/6 of it (a tier, as an example).
    const each = p.price_type === "structure" ? (p.base_price_in_cents as number) + (units - 1) * Math.round(((p.base_price_in_cents as number) * 5) / 6) : units * (p.base_price_in_cents as number);
    return { price_each_in_cents: each, charge_label: label, charge_length: units * period };
  }

  async function handle(method: string, path: string, q: Record<string, string>, multi: URLSearchParams, body: any): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const attrs = body?.data?.attributes ?? {};
    if (method === "GET" && path === "/companies/current") return answer(200, { data: res("companies", f.company), meta: {} });
    if (method === "GET" && path === "/settings/current") return answer(200, { data: res("settings", f.settings), meta: {} });
    if (method === "GET" && path === "/locations") return answer(200, page("locations", f.locations, q));
    if (method === "GET" && path === "/products") return answer(200, page("products", f.products, q));

    if (method === "GET" && path === "/inventory_availabilities") {
      for (const k of ["filter[from]", "filter[till]", "filter[item_id]", "filter[location_id]"]) if (!q[k]) return answer(400, { errors: [{ code: "invalid_filter", status: "400", detail: `${k} is required` }] });
      const from = wallMs(q["filter[from]"]);
      const till = wallMs(q["filter[till]"]);
      const rows = q["filter[item_id]"].split(",").map((id) => productOf(id)).filter((p) => p && p.tracking_type !== "none").map((p) => ({ id: randomUUID(), item_id: p!.id, available: Math.max(0, free(p!.id, q["filter[location_id]"], from, till)), plannable: Math.max(0, free(p!.id, q["filter[location_id]"], from, till)) }));
      return answer(200, { data: rows.map((r) => res("inventory_availabilities", r)), meta: {} });
    }
    if (method === "GET" && path === "/item_prices") {
      const from = wallMs(q["filter[from]"]);
      const till = wallMs(q["filter[till]"]);
      const ids = multi.getAll("filter[item_id][]");
      const rows = ids.flatMap((id) => {
        const pr = price(productOf(id), from, till);
        return pr ? [{ id: randomUUID(), item_id: id, from: out(from), till: out(till), ...pr }] : [];
      });
      return answer(200, { data: rows.map((r) => res("item_prices", r)), meta: {} });
    }

    if (method === "GET" && path === "/customers") return answer(200, page("customers", [...state.customers.values()].filter((c) => !q["filter[email]"] || c.email === q["filter[email]"]), q));
    if (method === "POST" && path === "/customers") {
      if (!attrs.name) return invalid("blank", "name can't be blank");
      const c = { id: randomUUID(), name: attrs.name, email: attrs.email ?? null };
      state.customers.set(c.id, c);
      return answer(201, { data: res("customers", c), meta: {} });
    }

    if (method === "GET" && path === "/orders") {
      const tag = q["filter[tag_list]"]?.toLowerCase();
      return answer(200, page("orders", [...state.orders.values()].filter((o) => !tag || o.tag_list.map((t) => t.toLowerCase()).includes(tag)).map(orderOut), q));
    }
    if (method === "POST" && path === "/orders") {
      if (!["new", "draft", "reserved", undefined].includes(attrs.status)) return invalid("invalid_status", "status must be new, draft or reserved");
      if (Number.isNaN(wallMs(attrs.starts_at)) || Number.isNaN(wallMs(attrs.stops_at)) || wallMs(attrs.stops_at) <= wallMs(attrs.starts_at)) return invalid("invalid_period", "starts_at and stops_at are required, stops_at after starts_at");
      for (const k of ["start_location_id", "stop_location_id"]) if (attrs[k] && !f.locations.some((l) => l.id === attrs[k])) return invalid("not_found", `${k} is not a location`);
      if (attrs.customer_id && !state.customers.has(attrs.customer_id)) return invalid("not_found", "customer_id is not a customer");
      const o: Order = { id: randomUUID(), status: attrs.status ?? "new", number: null, starts_at: attrs.starts_at, stops_at: attrs.stops_at, customer_id: attrs.customer_id ?? null, start_location_id: attrs.start_location_id ?? f.locations[0].id, stop_location_id: attrs.stop_location_id ?? f.locations[0].id, tag_list: attrs.tag_list ?? [], lines: [], updated_at: new Date(now()).toISOString() };
      state.orders.set(o.id, o);
      return answer(201, { data: res("orders", orderOut(o)), meta: {} });
    }
    const one = /^\/orders\/([0-9a-f-]{36})$/.exec(path);
    if (method === "GET" && one) {
      const o = state.orders.get(one[1]);
      return o ? answer(200, { data: res("orders", orderOut(o)), meta: {} }) : answer(404, { errors: [{ code: "not_found", status: "404" }] });
    }

    if (method === "POST" && path === "/order_fulfillments") {
      const o = state.orders.get(attrs.order_id);
      if (!o) return invalid("not_found", "order_id is not an order");
      if (["canceled", "archived"].includes(o.status)) return invalid("invalid_status", "Products cannot be booked on a canceled or archived order");
      const actions = Array.isArray(attrs.actions) ? attrs.actions : [];
      if (!actions.length) return invalid("blank", "actions can't be blank");
      const add: Order["lines"] = [];
      for (const a of actions) {
        if (a.action !== "book_product" || a.mode !== "create_new") return invalid("unsupported_action", "This stand-in takes book_product with create_new");
        if (!productOf(a.product_id) || !Number.isInteger(a.quantity) || a.quantity < 1) return invalid("invalid_action", "product_id and a quantity are required");
        add.push({ product_id: a.product_id, quantity: a.quantity });
      }
      const after = { ...o, lines: [...o.lines, ...add] };
      // Booking on a reserved or started order reserves at once: a shortage is refused unless confirmed.
      if (["reserved", "started"].includes(o.status) && !attrs.confirm_shortage && shortages(after).length) return invalid("items_not_available", "One or more items are not available", { warning: [], blocking: shortages(after) });
      o.lines = after.lines;
      return answer(200, { data: res("order_fulfillments", { id: randomUUID(), order_id: o.id }), meta: {} });
    }
    if (method === "POST" && path === "/order_status_transitions") {
      const o = state.orders.get(attrs.order_id);
      if (!o) return invalid("not_found", "order_id is not an order");
      if (attrs.transition_from !== o.status) return invalid("invalid_transition", `The order is ${o.status}, not ${attrs.transition_from}`);
      if (o.status === "canceled") return invalid("invalid_transition", "A canceled order cannot be resurrected");
      if (!["draft", "reserved", "archived", "canceled"].includes(attrs.transition_to)) return invalid("invalid_transition", "Cannot transition to started or stopped");
      if (attrs.transition_to === "reserved") {
        const s = shortages(o);
        if (s.length && !attrs.confirm_shortage) return invalid("items_not_available", "One or more items are not available", { warning: [], blocking: s });
        o.number ??= numbers++;
      }
      o.status = attrs.transition_to;
      o.updated_at = new Date(now()).toISOString();
      return answer(200, { data: res("order_status_transitions", { id: randomUUID(), order_id: o.id, transition_from: attrs.transition_from, transition_to: attrs.transition_to }), meta: {} });
    }
    if (method === "POST" && path === "/notes") {
      if (!attrs.owner_id || !attrs.owner_type || !attrs.body) return invalid("blank", "owner_id, owner_type and body are required");
      state.notes.push({ owner_id: attrs.owner_id, owner_type: attrs.owner_type, body: attrs.body });
      return answer(201, { data: res("notes", { id: randomUUID(), ...state.notes.at(-1)! }), meta: {} });
    }
    return answer(404, { errors: [{ code: "not_found", status: "404" }] });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    const m = /^([a-z0-9-]+)\.booqable\.com$/.exec(url.hostname);
    if (url.protocol !== "https:" || !m || !url.pathname.startsWith("/api/4/")) throw new TypeError(`The stand-in for Booqable was asked for another address: ${url.origin}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.pathname.slice("/api/4".length);
    const call: Call = { method: init.method, path, query: Object.fromEntries(url.searchParams), body };
    calls.push(call);
    if (m[1] !== SLUG) return answer(404, { errors: [{ code: "company_not_found", status: "404" }] });
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.tokens.has(auth)) return answer(401, { errors: [{ code: "unauthorized", status: "401" }] });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      // -1: Booqable does it, and the answer is lost on the way back.
      if (fault.status === -1) {
        await handle(init.method, path, call.query, url.searchParams, body);
        throw new TypeError("connection reset");
      }
      return answer(fault.status, fault.body ?? { errors: [{ code: "fault", status: String(fault.status) }] });
    }
    return handle(init.method, path, call.query, url.searchParams, body);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails; -1: done, then the answer is lost), with `body` when given. */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, body?: unknown) => faults.push({ status, times, match, body });
  /** An order the business made itself, reserved, for `product` over a wall-clock range. */
  const reserveDirectly = (productId: string, startsAt: string, stopsAt: string, quantity = 1, location: string = L.centraal) => {
    const o: Order = { id: randomUUID(), status: "reserved", number: numbers++, starts_at: startsAt, stops_at: stopsAt, customer_id: null, start_location_id: location, stop_location_id: location, tag_list: [], lines: [{ product_id: productId, quantity }], updated_at: new Date(now()).toISOString() };
    state.orders.set(o.id, o);
    return o;
  };
  return { fetch, state, calls, fail, reserveDirectly };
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

/** The adapter against a stand-in Booqable, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; booqable?: ReturnType<typeof fakeBooqable> } = {}) {
  const time = opts.time ?? clock();
  const booqable = opts.booqable ?? fakeBooqable({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createBooqable(e, { store, now: time.now, fetch: booqable.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, booqable, store, time, bizplug, connect, env: e };
}
