/**
 * A stand-in for a WooCommerce store's REST API v3, answering with the documented shapes
 * (https://woocommerce.github.io/woocommerce-rest-api-docs/: settings, taxes, products, variations, categories,
 * orders) and WordPress's index (/wp-json/). It takes the key as HTTP Basic auth, or (when `basicDropped`, as some
 * hosts do) only as the query string; pages lists with X-WP-TotalPages; refuses (400) an order without line items or
 * with a product it does not have; and works out an order's total as WooCommerce would for a pickup at the store:
 * the line totals, and each line's tax rounded per line. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, minorDigits, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createWooOrders } from "../src/orders.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 12:00 in London
export const STORE = "https://shop.example";
export const KEY = "ck_0123456789abcdef0123456789abcdef01234567";
export const SECRET = "cs_76543210fedcba9876543210fedcba9876543210";
export const BASE = "https://adapters.example";

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const setting = (id: string, value: string) => ({ id, label: id, type: "text", value });

export function fixtures() {
  return {
    site: { name: "Bloom &amp; Stem", description: "Flowers and plants", url: STORE, timezone_string: "Europe/London", gmt_offset: 0 },
    general: [
      setting("woocommerce_store_address", "4 Columbia Road"), setting("woocommerce_store_address_2", ""), setting("woocommerce_store_city", "London"), setting("woocommerce_store_postcode", "E2 7RG"),
      setting("woocommerce_default_country", "GB"), setting("woocommerce_currency", "GBP"), setting("woocommerce_calc_taxes", "yes"), setting("woocommerce_price_num_decimals", "2"),
    ],
    tax: [setting("woocommerce_prices_include_tax", "yes"), setting("woocommerce_tax_based_on", "shipping"), setting("woocommerce_tax_round_at_subtotal", "no")],
    taxes: [
      { id: 1, country: "GB", state: "", postcode: "", city: "", postcodes: [], cities: [], rate: "20.0000", name: "VAT", priority: 1, compound: false, shipping: true, order: 0, class: "standard" },
      { id: 2, country: "GB", state: "", postcode: "", city: "", postcodes: [], cities: [], rate: "5.0000", name: "VAT", priority: 1, compound: false, shipping: true, order: 0, class: "reduced-rate" },
      { id: 3, country: "FR", state: "", postcode: "", city: "", postcodes: [], cities: [], rate: "20.0000", name: "TVA", priority: 1, compound: false, shipping: true, order: 0, class: "standard" },
      { id: 4, country: "GB", state: "", postcode: "", city: "", postcodes: [], cities: [], rate: "0.0000", name: "Zero", priority: 1, compound: false, shipping: false, order: 0, class: "zero-rate" },
    ] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
    categories: [
      { id: 15, name: "Bouquets", slug: "bouquets", image: { src: "https://shop.example/wp-content/uploads/bouquets.jpg" } },
      { id: 16, name: "Plants", slug: "plants", image: null },
    ],
    products: [
      {
        id: 101, name: "Peony bouquet", type: "variable", status: "publish", catalog_visibility: "visible", short_description: "<p>Seasonal peonies, hand-tied.</p>", description: "", sku: "PEONY", price: "35.00",
        purchasable: true, tax_status: "taxable", tax_class: "", manage_stock: false, stock_quantity: null, stock_status: "instock", backorders: "no",
        categories: [{ id: 15, name: "Bouquets", slug: "bouquets" }], images: [{ id: 1, src: "https://shop.example/wp-content/uploads/peony.jpg" }, { id: 2, src: "http://shop.example/insecure.jpg" }], variations: [1011, 1012, 1013],
      },
      {
        id: 102, name: "Monstera in pot", type: "simple", status: "publish", catalog_visibility: "visible", short_description: "", description: "A big one &amp; easy.", sku: "MONSTERA", price: "24.99",
        purchasable: true, tax_status: "taxable", tax_class: "", manage_stock: true, stock_quantity: 4, stock_status: "instock", backorders: "no", categories: [{ id: 16, name: "Plants", slug: "plants" }], images: [], variations: [],
      },
      { id: 103, name: "Gift card", type: "simple", status: "publish", catalog_visibility: "visible", price: "25", purchasable: true, tax_status: "none", tax_class: "", manage_stock: false, stock_status: "instock", categories: [], images: [], variations: [] },
      { id: 104, name: "Plant food", type: "simple", status: "publish", catalog_visibility: "visible", price: "4.50", purchasable: true, tax_status: "taxable", tax_class: "reduced-rate", manage_stock: true, stock_quantity: 0, stock_status: "outofstock", backorders: "no", categories: [{ id: 16, name: "Plants", slug: "plants" }], images: [], variations: [] },
      { id: 105, name: "Hidden staff item", type: "simple", status: "publish", catalog_visibility: "hidden", price: "1", purchasable: true, categories: [], images: [], variations: [] },
      { id: 106, name: "Wedding package", type: "external", status: "publish", catalog_visibility: "visible", price: "900", purchasable: false, categories: [], images: [], variations: [] },
      { id: 107, name: "Vase by weight", type: "simple", status: "publish", catalog_visibility: "visible", price: "", purchasable: false, categories: [], images: [], variations: [] },
      { id: 108, name: "Draft bouquet", type: "simple", status: "draft", catalog_visibility: "visible", price: "10", purchasable: true, categories: [], images: [], variations: [] },
    ] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
    variations: [
      { id: 1011, parent: 101, status: "publish", sku: "PEONY-S", price: "35.00", purchasable: true, tax_status: "taxable", tax_class: "parent", manage_stock: true, stock_quantity: 6, stock_status: "instock", backorders: "no", attributes: [{ id: 1, name: "Size", option: "Small" }, { id: 2, name: "Colour", option: "Pink" }], image: { src: "https://shop.example/wp-content/uploads/peony-s.jpg" } },
      { id: 1012, parent: 101, status: "publish", sku: "PEONY-L", price: "55.50", purchasable: true, tax_status: "taxable", tax_class: "parent", manage_stock: "parent", stock_quantity: null, stock_status: "instock", backorders: "no", attributes: [{ id: 1, name: "Size", option: "Large" }, { id: 2, name: "Colour", option: "Pink" }], image: null },
      { id: 1013, parent: 101, status: "publish", sku: "", price: "40.00", purchasable: true, tax_status: "taxable", tax_class: "parent", manage_stock: false, stock_status: "instock", backorders: "no", attributes: [{ id: 1, name: "Size", option: "Medium" }, { id: 2, name: "Colour", option: "" }], image: null },
    ] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; body?: unknown };

/** The stand-in. `state` is what it holds now (orders it was sent); `calls` every request. */
export function fakeWoo(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, orders: new Map<number, any>(), keys: new Map([[KEY, SECRET]]), basicDropped: false }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let nextOrder = 500;
  const answer = (status: number, body: unknown, pages?: number) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(pages ? { "x-wp-totalpages": String(pages), "x-wp-total": "0" } : {}) } });
  const refuse = (status: number, code: string, message: string) => answer(status, { code, message, data: { status } });
  const list = (rows: unknown[], q: Record<string, string>) => {
    const per = Number(q.per_page ?? 10);
    const page = Number(q.page ?? 1);
    return answer(200, rows.slice((page - 1) * per, page * per), Math.max(1, Math.ceil(rows.length / per)));
  };
  const g = (id: string) => String(state.general.find((s) => s.id === id)?.value ?? "");
  const t = (id: string) => String(state.tax.find((s) => s.id === id)?.value ?? "");
  const cur = () => g("woocommerce_currency");
  const minor = (v: string) => {
    const d = minorDigits(cur());
    const [w, fr = ""] = v.split(".");
    return Number(w) * 10 ** d + Number((fr + "0".repeat(d)).slice(0, d) || "0");
  };
  const text = (m: number, dp: number) => {
    const d = minorDigits(cur());
    return (m / 10 ** d).toFixed(dp);
  };

  /** The order's total as WooCommerce works it out for a pickup at the store (its own arithmetic, not the adapter's). */
  function totals(lineItems: { product: any; variation?: any; quantity: number }[], dp: number) { // eslint-disable-line @typescript-eslint/no-explicit-any
    const [country, st = ""] = g("woocommerce_default_country").split(":");
    const pc = g("woocommerce_store_postcode").replace(/\s/g, "").toUpperCase();
    const here = (r: any) => (!r.country || r.country === country) && (!r.state || r.state === st) && (!r.postcodes?.length || r.postcodes.some((p: string) => (p.endsWith("*") ? pc.startsWith(p.slice(0, -1)) : p === pc))); // eslint-disable-line @typescript-eslint/no-explicit-any
    const included = t("woocommerce_prices_include_tax") === "yes";
    let sub = 0;
    let tax = 0;
    for (const l of lineItems) {
      const thing = l.variation ?? l.product;
      const total = minor(thing.price) * l.quantity;
      sub += total;
      const cls = (l.variation && l.variation.tax_class !== "parent" ? l.variation.tax_class : l.product.tax_class) || "standard";
      const taxed = g("woocommerce_calc_taxes") === "yes" && (l.variation?.tax_status ?? l.product.tax_status) === "taxable";
      const rates = taxed ? state.taxes.filter((r) => r.class === cls && here(r)).map((r) => Number(r.rate)) : [];
      const sum = rates.reduce((a, b) => a + b, 0);
      for (const r of rates) tax += Math.round(included ? (total * r) / (100 + sum) : (total * r) / 100);
    }
    return { total: text(included ? sub : sub + tax, dp), total_tax: text(tax, dp) };
  }

  function handle(method: string, path: string, q: Record<string, string>, body: any): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (method === "GET" && path === "/settings/general") return answer(200, state.general);
    if (method === "GET" && path === "/settings/tax") return answer(200, state.tax);
    if (method === "GET" && path === "/taxes") return list(state.taxes, q);
    if (method === "GET" && path === "/products/categories") return list(state.categories, q);
    if (method === "GET" && path === "/products") {
      const rows = state.products
        .filter((p) => !q.status || p.status === q.status)
        .filter((p) => !q.search || `${p.name} ${p.description ?? ""} ${p.short_description ?? ""}`.toLowerCase().includes(q.search.toLowerCase()))
        .filter((p) => !q.category || p.categories.some((c: { id: number }) => String(c.id) === q.category))
        .sort((a, b) => (q.orderby === "title" ? String(a.name).localeCompare(String(b.name)) : 0));
      return list(rows, q);
    }
    const product = /^\/products\/(\d+)$/.exec(path);
    if (product && method === "GET") {
      const p = state.products.find((x) => x.id === Number(product[1]));
      return p ? answer(200, p) : refuse(404, "woocommerce_rest_product_invalid_id", "Invalid ID.");
    }
    const variations = /^\/products\/(\d+)\/variations$/.exec(path);
    if (variations && method === "GET") return list(state.variations.filter((v) => v.parent === Number(variations[1])), q);
    const variation = /^\/products\/(\d+)\/variations\/(\d+)$/.exec(path);
    if (variation && method === "GET") {
      const v = state.variations.find((x) => x.parent === Number(variation[1]) && x.id === Number(variation[2]));
      return v ? answer(200, v) : refuse(404, "woocommerce_rest_product_variation_invalid_id", "Invalid ID.");
    }
    const dp = q.dp !== undefined ? Number(q.dp) : 2;
    if (method === "POST" && path === "/orders") {
      if (!Array.isArray(body?.line_items) || !body.line_items.length) return refuse(400, "woocommerce_rest_required_line_items", "Line items are required.");
      if (!["pending", "processing", "on-hold", "completed", "cancelled"].includes(body.status)) return refuse(400, "rest_invalid_param", "Invalid parameter(s): status");
      const items = [];
      for (const li of body.line_items) {
        const p = state.products.find((x) => x.id === li.product_id);
        const v = li.variation_id ? state.variations.find((x) => x.id === li.variation_id && x.parent === li.product_id) : undefined;
        if (!p || (li.variation_id && !v)) return refuse(400, "woocommerce_rest_invalid_product_id", "Product ID provided is invalid.");
        items.push({ product: p, variation: v, quantity: li.quantity });
      }
      const id = nextOrder++;
      const stamp = new Date(now()).toISOString().slice(0, 19);
      const order = { ...body, id, currency: cur(), ...totals(items, dp), date_created_gmt: stamp, date_modified_gmt: stamp, line_items: body.line_items.map((l: object, i: number) => ({ ...l, id: id * 10 + i })) };
      state.orders.set(id, order);
      return answer(201, order);
    }
    if (method === "GET" && path === "/orders") {
      const rows = [...state.orders.values()]
        .filter((o) => !q.search || JSON.stringify(o.billing ?? {}).toLowerCase().includes(q.search.toLowerCase()))
        .filter((o) => !q.after || o.date_created_gmt >= q.after);
      return list(rows, q);
    }
    const order = /^\/orders\/(\d+)$/.exec(path);
    if (order) {
      const o = state.orders.get(Number(order[1]));
      if (!o) return refuse(404, "woocommerce_rest_shop_order_invalid_id", "Invalid ID.");
      if (method === "GET") return answer(200, o);
      if (method === "PUT") {
        Object.assign(o, body, { date_modified_gmt: new Date(now()).toISOString().slice(0, 19) });
        return answer(200, o);
      }
      if (method === "DELETE") {
        state.orders.delete(o.id);
        return answer(200, o);
      }
    }
    return refuse(404, "rest_no_route", "No route was found matching the URL and request method.");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== STORE) throw new TypeError(`The stand-in for WooCommerce was asked for another address: ${url.origin}`);
    if (url.pathname === "/wp-json/" && init.method === "GET") {
      calls.push({ method: "GET", path: "/wp-json/", query: {} });
      return answer(200, { ...state.site, namespaces: ["wp/v2", "wc/v3"] });
    }
    if (!url.pathname.startsWith("/wp-json/wc/v3/")) return refuse(404, "rest_no_route", "No route was found matching the URL and request method.");
    const q = Object.fromEntries(url.searchParams);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call: Call = { method: init.method, path: url.pathname.slice("/wp-json/wc/v3".length), query: q, body };
    calls.push(call);
    const basic = /^Basic (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    const [k, s] = basic && !state.basicDropped ? Buffer.from(basic, "base64").toString().split(":") : [q.consumer_key, q.consumer_secret];
    if (!k || state.keys.get(k) !== s) return refuse(401, "woocommerce_rest_cannot_view", "Sorry, you cannot list resources.");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, fault.body ?? { code: "fault", message: "fault", data: { status: fault.status } });
    }
    return handle(init.method, call.path, q, body);
  };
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

export const FIELDS = { store_url: STORE, consumer_key: KEY, consumer_secret: SECRET, pickup_hours: "mon-sat 09:00-18:00", lead_minutes: "30" };

/** A resolver that puts the store on a public address (and anything named "internal" on a private one). */
export const publicLookup = async (host: string) => (host.includes("internal") ? ["10.0.0.5"] : host === "metadata.example" ? ["169.254.169.254"] : ["203.0.113.10"]);

export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; woo?: ReturnType<typeof fakeWoo> } = {}) {
  const time = opts.time ?? clock();
  const woo = opts.woo ?? fakeWoo({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createWooOrders(e, { store, now: time.now, fetch: woo.fetch as never, lookup: publicLookup });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, woo, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+44 7700 900123" };
