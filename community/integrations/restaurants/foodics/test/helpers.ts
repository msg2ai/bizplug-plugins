/**
 * A stand-in for the Foodics API v5, answering with the documented shapes (https://apidocs.foodics.com: Whoami,
 * Settings, Branches, Products, Orders; https://developers.foodics.com/guides/making-orders: the orders calculator,
 * creating an order with an id of the caller's, "Duplicate ID", declining a pending order). Lists answer 50 a page with
 * `links` and `meta`, `filter[...]` and `include=` as documented. Money is a JSON number in the business's currency.
 * Its tax is a stand-in's: one VAT rate on every product and option, included in the prices or added, as the
 * settings say, then the total rounded as `final_price_rounding_*` say. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, minorDigits, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createFoodicsOrders } from "../src/orders.ts";

export const NOW = Date.parse("2027-03-01T15:00:00Z"); // a Monday, 18:00 in Riyadh
export const API = "https://api.foodics.com/v5";
export const TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.stand-in.token";
export const BASE = "https://adapters.example";
export const BRANCH = "9598b48d-ffad-42da-bc43-46fe52b7d83a";
export const BRANCH_2 = "9598b48e-1646-446b-92b6-08dd59bc245e";

export type Call = { method: string; path: string; query: URLSearchParams; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const at = "2027-02-01 10:00:00";
const branchRow = (id: string, name: string, reference: string, online: boolean) => ({ id, name, name_localized: null, reference, type: 1, latitude: null, longitude: null, phone: online ? "+966 11 555 0100" : null, opening_from: "08:00", opening_to: "23:00", receives_online_orders: online, accepts_reservations: false, address: online ? "King Fahd Rd, Riyadh" : null, created_at: at, updated_at: at, deleted_at: null });
const option = (id: string, name: string, price: number, over: Record<string, unknown> = {}) => ({ branches: [], id, name, name_localized: null, sku: `sk-${id.slice(0, 4)}`, is_active: true, is_in_stock: true, costing_method: 2, price, cost: null, calories: null, created_at: at, updated_at: at, deleted_at: null, index: 0, ...over });
const modifier = (id: string, name: string, options: unknown[], pivot: Record<string, unknown>) => ({ options, pivot: { is_splittable_in_half: false, unique_options: true, minimum_options: 0, maximum_options: 3, free_options: 0, default_options_ids: [], excluded_options_ids: [], index: 0, ...pivot }, id, name, name_localized: null, is_ready: true, reference: null, created_at: at, updated_at: at, deleted_at: null });
const category = (id: string, name: string) => ({ id, name, name_localized: null, reference: null, image: id.startsWith("c1") ? "https://foodics-console.example/images/sandwiches.jpg" : null, created_at: at, updated_at: at, deleted_at: null });
const pivot = (price: number | null, is_active = true, is_in_stock = true) => ({ ...branchRow(BRANCH, "Olaya", "B01", true), pivot: { price, is_active, is_in_stock } });

export function fixtures() {
  const sandwiches = category("c1a1-sandwiches", "Sandwiches");
  const drinks = category("c2b2-drinks", "Hot drinks");
  const sweets = category("c3c3-sweets", "Sweets");
  const product = (id: string, name: string, price: number | null, over: Record<string, unknown> = {}) => ({
    category: sandwiches, branches: [], modifiers: [], id, sku: `sku-${id}`, barcode: null, name, name_localized: null, description: null, description_localized: null, image: null,
    is_active: true, is_stock_product: false, is_non_revenue: false, is_ready: true, pricing_method: 1, selling_method: 1, costing_method: 1, preparation_time: 10, price, cost: null,
    created_at: at, updated_at: at, deleted_at: null, meta: null, ...over,
  });
  return {
    whoami: { user: { id: "u1", name: "Owner", is_owner: true }, is_owner: true, scopes: ["general.read", "orders.limited.create", "orders.id.write", "orders.limited.decline", "orders.limited.read"], business: { id: "b1", name: "Qahwa House", country_iso_code: "SA", reference: 526215, is_blocked: false } },
    settings: { business_currency: "SAR", business_name: "Qahwa House", business_timezone: "+03:00", tax_inclusive_pricing: true, final_price_rounding_method: "average", final_price_rounding_level: 0.01 } as Record<string, unknown>,
    branches: [branchRow(BRANCH, "Olaya", "B01", true), branchRow(BRANCH_2, "Warehouse", "W01", false)],
    products: [
      product("p-shawarma", "Chicken shawarma", 18, {
        description: "Garlic, <b>pickles</b>, fries.", image: "https://foodics-console.example/images/shawarma.jpeg", branches: [pivot(19)],
        modifiers: [modifier("m-extras", "Extras", [option("o-garlic", "Garlic sauce", 0), option("o-cheese", "Extra cheese", 3), option("o-pickles", "Pickles", 1), option("o-jalapeno", "Jalapeño", 2, { is_in_stock: false })], { excluded_options_ids: ["o-pickles"], maximum_options: 2 })],
      }),
      product("p-coffee", "Arabic coffee", 12.5, { category: drinks, modifiers: [modifier("m-size", "Size", [option("o-small", "Small", 0), option("o-large", "Large", 4)], { minimum_options: 1, maximum_options: 1, default_options_ids: ["o-small"] })] }),
      product("p-kunafa", "Kunafa", 22, { category: sweets, branches: [pivot(null, true, false)] }),
      product("p-dates", "Sukkari dates (per kg)", 60, { category: sweets, selling_method: 2 }),
      product("p-off", "Old special", 30, { is_active: false }),
      product("p-closed", "Not at Olaya", 15, { branches: [pivot(15, false, true)] }),
      product("p-sauces", "Fries with sauces", 9, { modifiers: [modifier("m-sauce", "Sauces", [option("o-bbq", "BBQ", 1), option("o-ranch", "Ranch", 1)], { free_options: 1 })] }),
      product("p-odd", "Odd price", 10.005, { category: drinks }),
    ] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

const halfUp = (num: number, den: number) => Math.floor((2 * num + den) / (2 * den));

type Fault = { status: number; times: number; match: (c: Call) => boolean; body?: unknown };

/** The stand-in. `state` is what it holds now (orders it was sent); `calls` every request. */
export function fakeFoodics(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, orders: new Map<string, any>(), tokens: new Set([TOKEN]), vat: 15, reference: 1000 }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const invalid = (errors: Record<string, string[]>) => answer(422, { message: "The given data was invalid.", errors });
  const cur = () => String(state.settings.business_currency);
  const scale = () => 10 ** minorDigits(cur());
  const minor = (n: number) => Math.round(n * scale());
  const amount = (m: number) => m / scale();
  const page = <T>(rows: T[], q: URLSearchParams, path: string) => {
    const n = Math.max(1, Number(q.get("page") ?? 1));
    const last = Math.max(1, Math.ceil(rows.length / 50));
    const data = rows.slice((n - 1) * 50, n * 50);
    return { data, links: { first: `${API}${path}?page=1`, last: `${API}${path}?page=${last}`, prev: n > 1 ? `${API}${path}?page=${n - 1}` : null, next: n < last ? `${API}${path}?page=${n + 1}` : null }, meta: { current_page: n, from: data.length ? (n - 1) * 50 + 1 : null, last_page: last, path: `${API}${path}`, per_page: 50, to: data.length ? (n - 1) * 50 + data.length : null, total: rows.length } };
  };

  /** The calculation Foodics does for an order: the caller's unit prices, the VAT, the total rounded as the settings say. */
  function calculate(input: any): { errors?: Record<string, string[]>; result?: any } { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (typeof input?.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.id)) return { errors: { id: ["The id must be a valid UUID."] } };
    const branch = state.branches.find((b) => b.id === input.branch_id);
    if (!branch) return { errors: { branch_id: ["The selected branch id is invalid."] } };
    if (!Array.isArray(input.products) || !input.products.length) return { errors: { products: ["The products field is required."] } };
    const included = state.settings.tax_inclusive_pricing === true;
    const tax = (m: number) => (included ? (m * state.vat) / (100 + state.vat) : (m * state.vat) / 100) / scale();
    let sum = 0;
    let taxSum = 0;
    const products = [];
    for (const [i, p] of input.products.entries()) {
      if (!state.products.some((x) => x.id === p.product_id)) return { errors: { [`products.${i}.product_id`]: ["The selected products.0.product_id is invalid."] } };
      if (!Number.isInteger(p.quantity) || p.quantity < 1 || typeof p.unit_price !== "number") return { errors: { [`products.${i}.quantity`]: ["invalid"] } };
      const base = minor(p.unit_price) * p.quantity;
      const options = (p.options ?? []).map((o: { modifier_option_id: string; quantity: number; unit_price: number }) => {
        const t = minor(o.unit_price) * o.quantity;
        return { ...o, total_price: amount(t), taxes: [{ id: "tax-vat", rate: state.vat, amount: tax(t) }] };
      });
      const total = base + options.reduce((s: number, o: { total_price: number }) => s + minor(o.total_price), 0);
      sum += total;
      taxSum += tax(base) + options.reduce((s: number, o: { taxes: { amount: number }[] }) => s + o.taxes[0].amount, 0);
      products.push({ ...p, options, total_price: amount(total), discount_amount: 0, taxes: [{ id: "tax-vat", rate: state.vat, amount: tax(base) }] });
    }
    const pre = included ? sum : sum + taxSum * scale();
    const level = Math.round(Number(state.settings.final_price_rounding_level ?? 0.01) * scale());
    const method = state.settings.final_price_rounding_method;
    const rounded = method === "none" ? pre : method === "up" ? Math.ceil(pre / level) * level : method === "down" ? Math.floor(pre / level) * level : halfUp(Math.round(pre * 1e6), level * 1e6) * level;
    return { result: { ...input, products, subtotal_price: (sum - (included ? taxSum * scale() : 0)) / scale(), discount_amount: 0, rounding_amount: (rounded - pre) / scale(), total_price: amount(rounded) } };
  }

  function route(method: string, path: string, q: URLSearchParams, body: any): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (method === "GET" && path === "/whoami") return answer(200, { data: state.whoami });
    if (method === "GET" && path === "/settings") return answer(200, { data: state.settings });
    if (method === "GET" && path === "/branches") {
      const ref = q.get("filter[reference]");
      return answer(200, page(state.branches.filter((b) => !ref || b.reference === ref), q, path));
    }
    const branch = /^\/branches\/([^/]+)$/.exec(path);
    if (method === "GET" && branch) {
      const b = state.branches.find((x) => x.id === branch[1]);
      return b ? answer(200, { data: b }) : answer(404, { message: "Not Found" });
    }
    if (method === "GET" && path === "/products") {
      const active = q.get("filter[is_active]");
      const group = q.get("filter[groups.id]");
      const include = new Set((q.get("include") ?? "").split(",").filter(Boolean));
      const rows = state.products
        .filter((p) => !p.deleted_at && (active === null || String(p.is_active) === active) && (!group || (p.groups ?? []).includes(group)))
        .map((p) => {
          const { category: c, branches: b, modifiers: m, groups: _g, ...rest } = p;
          return { ...rest, ...(include.has("category") ? { category: c } : {}), ...(include.has("branches") ? { branches: b } : {}), ...(include.has("modifiers.options.branches") || include.has("modifiers") ? { modifiers: m } : {}) };
        });
      return answer(200, page(rows, q, path));
    }
    if (method === "POST" && path === "/orders_calculator") {
      const r = calculate(body);
      return r.errors ? invalid(r.errors) : answer(200, { data: r.result });
    }
    if (method === "POST" && path === "/orders") {
      const r = calculate(body);
      if (r.errors) return invalid(r.errors);
      if (state.orders.has(body.id)) return invalid({ id: ["Duplicate ID."] });
      if (![1, 2, 3, 4].includes(body.type)) return invalid({ type: ["The selected type is invalid."] });
      const branchRow = state.branches.find((b) => b.id === body.branch_id)!;
      if (!branchRow.receives_online_orders) return invalid({ branch_id: ["The branch does not receive online orders."] });
      if (body.customer_name !== undefined && (typeof body.customer_dial_code !== "number" || typeof body.customer_phone !== "string")) return invalid({ customer_phone: ["The customer phone field is required."] });
      if (body.due_at !== undefined && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(body.due_at)) return invalid({ due_at: ["The due at does not match the format Y-m-d H:i:s."] });
      const time = new Date(now()).toISOString().slice(0, 19).replace("T", " ");
      const order = { id: body.id, reference: String(++state.reference).padStart(5, "0"), type: body.type, source: 2, status: 1, total_price: r.result.total_price, subtotal_price: r.result.subtotal_price, rounding_amount: r.result.rounding_amount, branch: { id: body.branch_id }, due_at: body.due_at ?? null, customer_notes: body.customer_notes ?? null, meta: body.meta ?? null, products: r.result.products, created_at: time, updated_at: time, input: body };
      state.orders.set(body.id, order);
      const { input: _i, ...shown } = order;
      return answer(200, { data: shown });
    }
    const one = /^\/orders\/([^/]+)$/.exec(path);
    if (one) {
      const o = state.orders.get(one[1]);
      if (!o) return answer(404, { message: "Not Found" });
      const { input: _i, ...shown } = o;
      if (method === "GET") return answer(200, { order: shown });
      if (method === "PUT") {
        if (body?.status === 3) {
          if (o.status !== 1) return invalid({ status: ["You can only decline pending orders."] });
          o.status = 3;
          o.updated_at = new Date(now()).toISOString().slice(0, 19).replace("T", " ");
        }
        const { input: _x, ...after } = o;
        return answer(200, { data: after });
      }
    }
    return answer(404, { message: "Not Found" });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== new URL(API).origin) throw new TypeError(`The stand-in for Foodics was asked for another address: ${url.origin}`);
    if (!url.pathname.startsWith("/v5/")) return answer(404, { message: "Not Found" });
    const path = url.pathname.slice(3);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call: Call = { method: init.method, path, query: url.searchParams, ...(body !== undefined ? { body } : {}) };
    calls.push(call);
    const auth = init.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !state.tokens.has(auth.slice(7))) return answer(401, { message: "Unauthenticated." });
    if (init.headers.accept !== "application/json") return answer(406, { message: "Not Acceptable" });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, fault.body ?? { message: "fault" }, fault.status === 429 ? { "retry-after": "12" } : {});
    }
    return route(init.method, path, url.searchParams, body);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails), with `body` when given. */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, body?: unknown) => faults.push({ status, times, match, body });
  return { fetch, state, calls, fail };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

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

export const FIELDS = { access_token: TOKEN, branch: "B01", pickup_hours: "mon-sun 08:00-23:00", lead_minutes: "20" };

/** The adapter against a stand-in Foodics, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; foodics?: ReturnType<typeof fakeFoodics> } = {}) {
  const time = opts.time ?? clock();
  const foodics = opts.foodics ?? fakeFoodics({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createFoodicsOrders(e, { store, now: time.now, fetch: foodics.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, foodics, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Sara Al-Qahtani", email: "sara@example.com", phone: "+966 56 544 5254" };
