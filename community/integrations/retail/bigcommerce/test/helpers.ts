/**
 * A stand-in for BigCommerce's REST Management API, answering with the documented shapes
 * (https://docs.bigcommerce.com/developer/api-reference/rest/admin): V3 lists as `{ data, meta: { pagination } }`, V2
 * lists as bare arrays and an empty one as 204, errors as BigCommerce writes them, money as numbers in the V3 catalog
 * and as four-decimal text in V2 orders ("129.0000"). It checks what the docs say is required (an order's products or
 * consignments and a billing ZIP of two or more characters, a variant of the product, a required modifier) and that
 * `include=modifiers` caps a page at 10 products. Its tax is a stand-in's: prices entered with 20 % VAT, or, when the
 * store is switched to prices without tax, 8.875 % added. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createBigCommerceOrders } from "../src/orders.ts";

export const NOW = Date.parse("2027-03-01T10:00:00Z"); // a Monday, 10:00 in London
export const HASH = "a1b2c3d4e5";
export const TOKEN = "stand_in_access_token_0123456789abcdef";
export const BASE = "https://adapters.example";
export const API = "https://api.bigcommerce.com";

export type Call = { method: string; path: string; query: URLSearchParams; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const img = (n: string) => `https://cdn11.bigcommerce.example/s-${HASH}/products/${n}.jpg`;
const variant = (id: number, product: number, price: number | null, opts: [string, string][], over: Record<string, unknown> = {}) => ({
  id, product_id: product, sku: `SKU-${id}`, price, calculated_price: price, inventory_level: 0, purchasing_disabled: false, image_url: "",
  option_values: opts.map(([option_display_name, label], i) => ({ id: id * 10 + i, label, option_id: 900 + i, option_display_name })), ...over,
});

export function fixtures() {
  const simple = (id: number, name: string, price: number, over: Record<string, unknown> = {}) => ({
    id, name, type: "physical", sku: `P-${id}`, description: "", price, calculated_price: price, categories: [] as number[], inventory_level: 0, inventory_tracking: "none", is_visible: true, availability: "available",
    base_variant_id: id * 10, variants: [variant(id * 10, id, price, [])], images: [], modifiers: [], bulk_pricing_rules: [], ...over,
  });
  return {
    store: { id: HASH, name: "Linen & Co", domain: "linen.example", secure_url: "https://linen.example", country: "United Kingdom", country_code: "GB", phone: "+44 20 7946 0000", timezone: { name: "Europe/London" }, currency: "GBP", decimal_places: 2, is_price_entered_with_tax: true, default_channel_id: 1 },
    locations: [
      {
        id: 1, code: "SHOP", label: "Brick Lane shop", enabled: true, type_id: "PHYSICAL", time_zone: "Europe/London",
        address: { address1: "12 Brick Lane", address2: "", city: "London", state: "", zip: "E1 6RF", phone: "+44 20 7946 0001", country_code: "GBR" },
        operating_hours: { monday: { open: true, opening: "09:00", closing: "18:00" }, tuesday: { open: true, opening: "09:00", closing: "18:00" }, wednesday: { open: true, opening: "09:00", closing: "18:00" }, thursday: { open: true, opening: "09:00", closing: "18:00" }, friday: { open: true, opening: "09:00", closing: "18:00" }, saturday: { open: true, opening: "10:00", closing: "16:00" }, sunday: { open: false, opening: "00:00", closing: "00:00" } },
      },
      { id: 2, code: "WH", label: "Warehouse", enabled: false, type_id: "PHYSICAL", time_zone: "Europe/London", address: { address1: "1 Dock Rd", city: "London", zip: "E16 1AA", country_code: "GBR" }, operating_hours: {} },
    ],
    categories: [
      { category_id: 21, name: "Jackets", is_visible: true, image_url: "https://cdn11.bigcommerce.example/jackets.jpg", sort_order: 1 },
      { category_id: 22, name: "Bags", is_visible: true, image_url: "", sort_order: 2 },
      { category_id: 23, name: "Hidden", is_visible: false, sort_order: 3 },
    ],
    products: [
      {
        id: 111, name: "Linen blazer", type: "physical", sku: "LB", description: "<p>Unlined, <b>washed</b> linen.</p>", price: 129, calculated_price: 129, categories: [21, 23], inventory_level: 8, inventory_tracking: "variant", is_visible: true, availability: "available", base_variant_id: null,
        variants: [
          variant(201, 111, 129, [["Colour", "Black"], ["Size", "M"]], { inventory_level: 3, image_url: img("blazer-black") }),
          variant(202, 111, 139, [["Colour", "Black"], ["Size", "L"]], { inventory_level: 0 }),
          variant(203, 111, 129, [["Colour", "Navy"], ["Size", "M"]], { inventory_level: 5 }),
        ],
        images: [{ url_standard: img("blazer-back"), is_thumbnail: false, sort_order: 1 }, { url_standard: img("blazer"), is_thumbnail: true, sort_order: 2 }, { url_standard: "http://insecure.example/x.jpg", is_thumbnail: false, sort_order: 3 }],
        modifiers: [{ id: 31, type: "dropdown", required: false, display_name: "Monogram", sort_order: 1, option_values: [{ id: 41, label: "None", is_default: true, sort_order: 0, adjusters: { price: null } }, { id: 42, label: "Initials", is_default: false, sort_order: 1, adjusters: { price: { adjuster: "relative", adjuster_value: 12 } } }] }],
        bulk_pricing_rules: [],
      },
      simple(112, "Canvas tote", 24.5, {
        categories: [22], images: [{ url_standard: img("tote"), is_thumbnail: true, sort_order: 0 }],
        modifiers: [{ id: 32, type: "radio_buttons", required: true, display_name: "Strap", sort_order: 0, option_values: [{ id: 43, label: "Cotton", is_default: true, sort_order: 0, adjusters: { price: null } }, { id: 44, label: "Leather", sort_order: 1, adjusters: { price: { adjuster: "percentage", adjuster_value: 20 } } }, { id: 45, label: "Gold chain", sort_order: 2, adjusters: { price: { adjuster: "relative", adjuster_value: 40 }, purchasing_disabled: { status: true } } }] }],
      }),
      simple(113, "Odd price", 10.005),
      simple(114, "Spring preview", 99, { is_visible: false }),
      simple(115, "Engraved pen", 30, { modifiers: [{ id: 33, type: "text", required: true, display_name: "Engraving", option_values: [] }] }),
      simple(116, "Linen socks", 9, { inventory_tracking: "product", inventory_level: 5 }),
      simple(117, "Wooden buttons", 1, { bulk_pricing_rules: [{ id: 1, quantity_min: 10, quantity_max: 0, type: "percent", amount: 10 }] }),
      simple(118, "Style e-book", 5, { type: "digital" }),
    ] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

const money = (minor: number) => `${(minor / 100).toFixed(4)}`;
const minorOf = (n: number) => Math.round(n * 100);

type Fault = { status: number; times: number; match: (c: Call) => boolean; body?: unknown };

/** The stand-in. `state` is what it holds now (orders it was sent); `calls` every request. */
export function fakeBigCommerce(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = {
    ...f,
    orders: new Map<number, any>(), // eslint-disable-line @typescript-eslint/no-explicit-any
    tokens: new Set([TOKEN]),
    /** The API account's scopes, by the path family they open. */
    scopes: new Set(["products", "orders", "information", "inventory"]),
    vat: 20,
    salesTax: 8.875,
    /** Added to every order BigCommerce prices (minor units): a price the catalog does not show. */
    orderDelta: 0,
  };
  let nextOrder = 100;
  const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const v2error = (status: number, message: string) => answer(status, [{ status, message }]);
  const v3error = (status: number, title: string, errors: Record<string, string> = {}) => answer(status, { status, title, type: "https://developer.bigcommerce.com/api-docs/getting-started/api-status-codes", errors });
  const rfc2822 = (ms: number) => new Date(ms).toUTCString().replace("GMT", "+0000");

  /** A product as a page of V3 shows it with `include`. */
  const shown = (p: any, include: string[]) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const { variants, images, modifiers, bulk_pricing_rules, ...rest } = p;
    return { ...rest, ...(include.includes("variants") ? { variants } : {}), ...(include.includes("images") ? { images } : {}), ...(include.includes("modifiers") ? { modifiers } : {}), ...(include.includes("bulk_pricing_rules") ? { bulk_pricing_rules } : {}) };
  };

  function listProducts(q: URLSearchParams) {
    const include = (q.get("include") ?? "").split(",").filter(Boolean);
    const max = include.includes("modifiers") || include.includes("options") ? 10 : 250;
    const limit = Math.min(Number(q.get("limit") ?? 50), max);
    const page = Number(q.get("page") ?? 1);
    let rows = [...state.products];
    if (q.get("is_visible") === "true") rows = rows.filter((p) => p.is_visible);
    if (q.get("type")) rows = rows.filter((p) => p.type === q.get("type"));
    if (q.get("id:in")) {
      const ids = q.get("id:in")!.split(",").map(Number);
      rows = rows.filter((p) => ids.includes(p.id));
    }
    if (q.get("categories:in")) {
      const ids = q.get("categories:in")!.split(",").map(Number);
      rows = rows.filter((p) => p.categories.some((c: number) => ids.includes(c)));
    }
    if (q.get("keyword")) {
      const words = q.get("keyword")!.toLowerCase().split(/\s+/);
      rows = rows.filter((p) => words.every((w) => `${p.name} ${p.description} ${p.sku}`.toLowerCase().includes(w)));
    }
    if (q.get("sort") === "name") rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const total = rows.length;
    const data = rows.slice((page - 1) * limit, page * limit).map((p) => (q.get("include_fields") ? { id: p.id, name: p.name } : shown(p, include)));
    return answer(200, { data, meta: { pagination: { total, count: data.length, per_page: limit, current_page: page, total_pages: Math.max(1, Math.ceil(total / limit)), links: {} } } });
  }

  /** An order as BigCommerce prices it: the catalog prices, modifiers, and its tax. */
  function priceOrder(body: any): { error?: Response; lines?: any[]; sub?: number } { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!Array.isArray(body?.products) || !body.products.length) return { error: v2error(400, "The field 'products' or 'consignments' is required.") };
    if (typeof body?.billing_address?.zip !== "string" || body.billing_address.zip.length < 2) return { error: v2error(400, "The field 'zip' is invalid.") };
    const lines: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const l of body.products) {
      const p = state.products.find((x) => x.id === l.product_id);
      if (!p) return { error: v2error(400, `Product ${l.product_id} not found.`) };
      if (!Number.isInteger(l.quantity) || l.quantity < 1) return { error: v2error(400, "The field 'quantity' is invalid.") };
      const real = p.variants.filter((v: any) => v.option_values.length); // eslint-disable-line @typescript-eslint/no-explicit-any
      const v = l.variant_id !== undefined ? p.variants.find((x: any) => x.id === l.variant_id) : real.length ? undefined : p.variants[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
      if (!v) return { error: v2error(400, "The product requires a variant.") };
      const chosen = l.product_options ?? [];
      let unit = minorOf(v.calculated_price ?? p.calculated_price);
      for (const m of p.modifiers) {
        const pick = chosen.find((o: { id: number }) => o.id === m.id);
        if (!pick) {
          if (m.required) return { error: v2error(400, `The option '${m.display_name}' is required.`) };
          continue;
        }
        const val = m.option_values.find((x: { id: number }) => String(x.id) === pick.value);
        if (!val) return { error: v2error(400, "The option value is invalid.") };
        const adj = val.adjusters?.price;
        if (adj?.adjuster === "relative") unit += minorOf(adj.adjuster_value);
        if (adj?.adjuster === "percentage") unit += Math.round((unit * adj.adjuster_value) / 100);
      }
      lines.push({ product: p, variant: v, quantity: l.quantity, total: unit * l.quantity });
    }
    return { lines, sub: lines.reduce((s, l) => s + l.total, 0) };
  }

  const orderView = (o: any) => ({ ...o.view, date_modified: rfc2822(o.modified) }); // eslint-disable-line @typescript-eslint/no-explicit-any

  function route(c: Call): Response {
    const p = c.path;
    const family = p.startsWith("/v3/catalog") ? "products" : p.startsWith("/v2/orders") ? "orders" : p.startsWith("/v2/store") ? "information" : p.startsWith("/v3/inventory") ? "inventory" : "";
    if (!state.scopes.has(family)) return v3error(403, "You don't have a required scope to access the endpoint");
    if (c.method === "GET" && p === "/v2/store") return answer(200, state.store);
    if (c.method === "GET" && p === "/v3/inventory/locations") {
      let rows = state.locations;
      if (c.query.get("location_id:in")) rows = rows.filter((l) => c.query.get("location_id:in")!.split(",").map(Number).includes(l.id));
      if (c.query.get("is_active") === "true") rows = rows.filter((l) => l.enabled);
      return answer(200, { data: rows, meta: { pagination: { total: rows.length, count: rows.length, per_page: 50, current_page: 1, total_pages: 1 } } });
    }
    if (c.method === "GET" && p === "/v3/catalog/products") return listProducts(c.query);
    if (c.method === "GET" && p === "/v3/catalog/trees/categories") {
      const ids = (c.query.get("category_id:in") ?? "").split(",").filter(Boolean).map(Number);
      const rows = state.categories.filter((x) => !ids.length || ids.includes(x.category_id));
      return answer(200, { data: rows, meta: { pagination: { total: rows.length, count: rows.length, per_page: 250, current_page: 1, total_pages: 1 } } });
    }
    if (c.method === "GET" && p === "/v2/orders") {
      const ext = c.query.get("external_order_id");
      const rows = [...state.orders.values()].filter((o) => !o.view.is_deleted && (!ext || o.view.external_order_id === ext)).slice(0, Number(c.query.get("limit") ?? 50)).map(orderView);
      return rows.length ? answer(200, rows) : new Response(null, { status: 204 });
    }
    if (c.method === "POST" && p === "/v2/orders") {
      const priced = priceOrder(c.body);
      if (priced.error) return priced.error;
      const sub = priced.sub! + state.orderDelta;
      const incl = state.store.is_price_entered_with_tax;
      const tax = incl ? priced.lines!.reduce((s, l) => s + Math.round((l.total * state.vat) / (100 + state.vat)), 0) : Math.round((sub * state.salesTax) / 100);
      const id = nextOrder++;
      const view = {
        id, status_id: c.body.status_id ?? 1, status: c.body.status_id === 7 ? "Awaiting Payment" : "Pending", is_deleted: false, customer_id: c.body.customer_id ?? 0,
        subtotal_ex_tax: money(incl ? sub - tax : sub), subtotal_inc_tax: money(incl ? sub : sub + tax), total_ex_tax: money(incl ? sub - tax : sub), total_inc_tax: money(incl ? sub : sub + tax), total_tax: money(tax),
        currency_code: state.store.currency, default_currency_code: state.store.currency, external_source: c.body.external_source ?? null, external_order_id: c.body.external_order_id ?? "", is_tax_inclusive_pricing: incl,
        billing_address: c.body.billing_address, staff_notes: c.body.staff_notes ?? "", customer_message: c.body.customer_message ?? "",
      };
      state.orders.set(id, { view, input: c.body, modified: now() });
      return answer(201, orderView(state.orders.get(id)));
    }
    const one = /^\/v2\/orders\/(\d+)$/.exec(p);
    if (one) {
      const o = state.orders.get(Number(one[1]));
      if (!o) return v2error(404, "The requested resource was not found.");
      if (c.method === "GET") return answer(200, orderView(o));
      if (c.method === "PUT") {
        if (Number.isInteger(c.body?.status_id)) {
          o.view.status_id = c.body.status_id;
          o.view.status = c.body.status_id === 5 ? "Cancelled" : String(c.body.status_id);
        }
        o.modified = now();
        return answer(200, orderView(o));
      }
      if (c.method === "DELETE") {
        o.view.is_deleted = true;
        return new Response(null, { status: 204 });
      }
    }
    return v3error(404, "The route is not found, check the URL");
  }

  const fetch = async (u: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const url = new URL(u);
    if (url.origin !== API) throw new TypeError(`The stand-in for BigCommerce was asked for another address: ${url.origin}`);
    const m = /^\/stores\/([a-z0-9]+)(\/.*)$/.exec(url.pathname);
    if (!m || m[1] !== HASH) return v3error(404, "Store not found");
    const call: Call = { method: init.method ?? "GET", path: m[2], query: url.searchParams, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    if (!state.tokens.has(init.headers?.["x-auth-token"] ?? "")) return v3error(401, "Unauthorized: the access token is not valid");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, fault.body ?? [{ status: fault.status, message: "fault" }]);
    }
    return route(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails), with `body` when given. */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, body?: unknown) => faults.push({ status, times, match, body });
  return { fetch, state, calls, fail };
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

export const FIELDS = { store_hash: HASH, access_token: TOKEN, lead_minutes: "30" };

/** The adapter against a stand-in BigCommerce, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; bc?: ReturnType<typeof fakeBigCommerce> } = {}) {
  const time = opts.time ?? clock();
  const bc = opts.bc ?? fakeBigCommerce({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createBigCommerceOrders(e, { store, now: time.now, fetch: bc.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, bc, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+44 7700 900142" };
