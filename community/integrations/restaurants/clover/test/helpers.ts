/**
 * A stand-in for Clover's REST API v3, answering with the documented shapes (the OpenAPI blocks of
 * https://docs.clover.com/dev/reference: merchants, properties, address, items, categories, modifier_groups,
 * order_types, atomic_order/checkouts, atomic_order/orders, orders). Lists come as `{ elements, href }` and expanded
 * collections as `{ elements }`, as Clover answers them; amounts are cents; a tax rate's 100% is 10,000,000. It
 * refuses what the reference marks required (a User-Agent, an order type for an atomic order, an inventory item that
 * exists) and computes totals as a stand-in would: sales tax added per rate, rounded half up; VAT included. Nothing
 * here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

/** A Monday, 08:00 in New York. */
export const NOW = Date.parse("2027-03-01T13:00:00Z");
export const BASE = "https://clover.adapter.example";
export const API = "https://api.clover.com";
export const MID = "HSC7Q4J2W8K1N";
export const TOKEN = "clover-merchant-token-hudson";
export const FIELDS = { merchant_id: MID, api_token: TOKEN };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 212 555 0100" };

/** NYC sales tax, 8.875%, in Clover's units. */
const NYC = { id: "TAXNYC0000001", name: "NYC Sales Tax", rate: 887_500, isDefault: true };
const els = <T,>(rows: T[]) => ({ elements: rows });

export function fixtures(opts: { vat?: boolean } = {}) {
  const tax = opts.vat ? [{ id: "VAT0000000023", name: "VAT 23%", rate: 2_300_000, isDefault: true }] : [NYC];
  return {
    merchant: { id: MID, name: "Hudson Street Café", reseller_id: "R1", address: { href: "x" } },
    properties: opts.vat
      ? { merchantRef: { id: MID }, defaultCurrency: "EUR", timezone: "Europe/Dublin", vat: true, vatTaxName: "VAT", trackStock: false }
      : { merchantRef: { id: MID }, defaultCurrency: "USD", timezone: "America/New_York", vat: false, trackStock: false },
    address: { address1: "120 Hudson St", city: "New York", state: "NY", zip: "10013", country: "US" },
    categories: [
      { id: "CATBREAKFAST1", name: "Breakfast", sortOrder: 1 },
      { id: "CATDRINKS0002", name: "Drinks", sortOrder: 2 },
      { id: "CATOLD0000003", name: "Old menu", sortOrder: 3, deleted: true },
    ],
    modifierGroups: [
      { id: "MGEXTRAS00001", name: "Extras", minRequired: 0, maxAllowed: 2, modifiers: els([{ id: "MODBACON00001", name: "Bacon", price: 200, available: true }, { id: "MODAVOCADO002", name: "Avocado", price: 150, available: true }, { id: "MODLOX0000003", name: "Lox", price: 500, available: false }]) },
      { id: "MGSIZE0000002", name: "Size", minRequired: 1, maxAllowed: 1, modifiers: els([{ id: "MODSMALL00004", name: "Small", available: true }, { id: "MODLARGE00005", name: "Large", price: 75, available: true }]) },
      { id: "MGSAUCE000003", name: "Sauce", minRequired: 1, maxAllowed: 1, modifiers: els([{ id: "MODBUFFALO006", name: "Buffalo", price: 0, available: false }]) },
    ],
    items: [
      { id: "ITBAGEL000001", name: "Bagel with cream cheese", price: 450, priceType: "FIXED", sku: "BAG-1", hidden: false, available: true, categories: els([{ id: "CATBREAKFAST1" }]), modifierGroups: els([{ id: "MGEXTRAS00001" }]), taxRates: els(tax) },
      { id: "ITCOFFEE00002", name: "Drip coffee", price: 275, priceType: "FIXED", hidden: false, available: true, categories: els([{ id: "CATDRINKS0002" }]), modifierGroups: els([{ id: "MGSIZE0000002" }]), taxRates: els(tax) },
      { id: "ITWATER000003", name: "Bottled water", price: 200, priceType: "FIXED", hidden: false, available: true, categories: els([{ id: "CATDRINKS0002" }]), modifierGroups: els([]), taxRates: els([]) },
      { id: "ITSALAD000004", name: "Salad bar", price: 1299, priceType: "PER_UNIT", unitName: "lb", hidden: false, available: true, categories: els([{ id: "CATBREAKFAST1" }]), taxRates: els(tax) },
      { id: "ITSPECIAL0005", name: "Daily special", price: 0, priceType: "VARIABLE", hidden: false, available: true, categories: els([{ id: "CATBREAKFAST1" }]), taxRates: els(tax) },
      { id: "ITSTAFF000006", name: "Staff meal", price: 500, priceType: "FIXED", hidden: true, available: true, categories: els([{ id: "CATBREAKFAST1" }]), taxRates: els(tax) },
      { id: "ITMUFFIN00007", name: "Blueberry muffin", price: 325, priceType: "FIXED", hidden: false, available: false, categories: els([{ id: "CATBREAKFAST1" }]), taxRates: els(tax) },
      { id: "ITWINGS000008", name: "Wings", price: 1100, priceType: "FIXED", hidden: false, available: true, categories: els([{ id: "CATBREAKFAST1" }]), modifierGroups: els([{ id: "MGSAUCE000003" }]), taxRates: els(tax) },
    ],
    orderTypes: [
      { id: "OTDINEIN00001", label: "Dine In", labelKey: "com.clover.order.type.dine_in", isDefault: true, isHidden: false, taxable: true },
      { id: "OTTAKEOUT0002", label: "Take Out", labelKey: "com.clover.order.type.take_out", isDefault: false, isHidden: false, taxable: true },
      { id: "OTDELIVERY003", label: "Delivery", isDefault: false, isHidden: false, isDeleted: true },
    ],
  };
}

export type Call = { origin: string; method: string; path: string; query: URLSearchParams; body?: any; auth: string; agent: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Fault = { status: number; times: number; match: (c: Call) => boolean };

/** The stand-in. `state` is what it holds (orders it was sent); `calls` every request; `fail` makes calls fail. */
export function fakeClover(opts: { now?: () => number; vat?: boolean } = {}) {
  const now = opts.now ?? Date.now;
  const f = fixtures(opts);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, orders: new Map<string, any>(), tokens: new Map([[TOKEN, MID]]), atomicStateOpen: false, createExtra: 0 }; // eslint-disable-line @typescript-eslint/no-explicit-any
  let next = 1;
  const ok = (body: unknown, status = 200) => new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ message }, status);
  const list = (rows: unknown[], q: URLSearchParams) => {
    const limit = Math.min(Number(q.get("limit") ?? 100), 1000);
    const offset = Number(q.get("offset") ?? 0);
    return ok({ elements: rows.slice(offset, offset + limit), href: "https://api.clover.com/..." });
  };

  /** Totals as Clover computes them for a cart (an error text when the cart cannot be made). */
  function priced(cart: any): { lines: any[]; subtotal: number; tax: number; summaries: any[] } | string { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!cart?.orderType?.id || !state.orderTypes.some((t) => t.id === cart.orderType.id && !t.isDeleted)) return "orderType is required";
    const byRate = new Map<string, { rate: typeof NYC; gross: number }>();
    const lines = [];
    let subtotal = 0;
    for (const li of cart.lineItems ?? []) {
      const it = state.items.find((i) => i.id === li.item?.id);
      if (!it) return `item ${li.item?.id} not found`;
      const mods = (li.modifications ?? []).map((m: { modifier: { id: string } }) => state.modifierGroups.flatMap((g) => g.modifiers.elements as any[]).find((x) => x.id === m.modifier?.id)); // eslint-disable-line @typescript-eslint/no-explicit-any
      if (mods.some((m: unknown) => !m)) return "modifier not found";
      const price = it.price + mods.reduce((s: number, m: { price?: number }) => s + (m.price ?? 0), 0);
      subtotal += price;
      for (const r of it.taxRates.elements as (typeof NYC)[]) byRate.set(r.id, { rate: r, gross: (byRate.get(r.id)?.gross ?? 0) + price });
      lines.push({ id: `LI${next++}`, item: { id: it.id }, name: it.name, price: it.price, ...(li.note ? { note: li.note } : {}), modifications: mods.map((m: { id: string; name: string; price?: number }) => ({ id: `MO${next++}`, name: m.name, amount: m.price ?? 0, modifier: { id: m.id } })) });
    }
    const summaries = [...byRate.values()].map(({ rate, gross }) => ({ id: rate.id, name: rate.name, rate: rate.rate, amount: opts.vat ? Math.round((gross * rate.rate) / (10_000_000 + rate.rate)) : Math.round((gross * rate.rate) / 10_000_000) }));
    return { lines, subtotal, tax: summaries.reduce((s, x) => s + x.amount, 0), summaries };
  }

  async function handle(method: string, path: string, q: URLSearchParams, body: any): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (method === "GET" && path === "") return ok(f.merchant);
    if (method === "GET" && path === "/properties") return ok(f.properties);
    if (method === "GET" && path === "/address") return ok(f.address);
    if (method === "GET" && path === "/categories") return list(state.categories, q);
    if (method === "GET" && path === "/modifier_groups") return list(state.modifierGroups.map((g) => (q.get("expand")?.includes("modifiers") ? g : { ...g, modifiers: undefined })), q);
    if (method === "GET" && path === "/items") {
      const expand = new Set((q.get("expand") ?? "").split(","));
      return list(state.items.map((i) => Object.fromEntries(Object.entries(i).filter(([k]) => !["categories", "modifierGroups", "taxRates"].includes(k) || expand.has(k)))), q);
    }
    if (method === "GET" && path === "/order_types") return list(state.orderTypes, q);
    if (method === "POST" && (path === "/atomic_order/checkouts" || path === "/atomic_order/orders")) {
      const p = priced(body?.orderCart);
      if (typeof p === "string") return no(400, p);
      const total = opts.vat ? p.subtotal : p.subtotal + p.tax;
      if (path === "/atomic_order/checkouts") return ok({ id: `CHK${next++}`, orderCart: { lineItems: p.lines }, createdTime: now(), total, subtotal: p.subtotal, totalTaxAmount: p.tax, taxSummaries: p.summaries, isVat: opts.vat === true });
      const id = `ORD${String(next++).padStart(10, "0")}`;
      const o = { id, currency: body.orderCart.currency, total: total + state.createExtra, paymentState: "OPEN", state: state.atomicStateOpen ? "open" : null, title: body.orderCart.title, note: body.orderCart.note, orderType: body.orderCart.orderType, isVat: opts.vat === true, createdTime: now(), modifiedTime: now(), lineItems: els(p.lines) };
      state.orders.set(id, o);
      return ok(o);
    }
    if (method === "GET" && path === "/orders") {
      const filter = q.get("filter") ?? "";
      const title = filter.startsWith("title=") ? filter.slice(6) : null;
      return list([...state.orders.values()].filter((o) => title === null || o.title === title), q);
    }
    const one = /^\/orders\/([A-Z0-9]+)$/.exec(path);
    if (one) {
      const o = state.orders.get(one[1]);
      if (!o) return no(404, "Order not found");
      if (method === "GET") return ok(o);
      if (method === "POST") {
        Object.assign(o, body, { id: o.id, modifiedTime: now() });
        return ok(o);
      }
      if (method === "DELETE") {
        state.orders.delete(o.id);
        return ok(undefined);
      }
    }
    return no(404, "Not found");
  }

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const m = /^\/v3\/merchants\/([^/]+)(.*)$/.exec(u.pathname);
    const call: Call = { origin: u.origin, method: init.method, path: m ? m[2] : u.pathname, query: u.searchParams, auth: (init.headers.authorization ?? "").replace(/^Bearer /, ""), agent: init.headers["user-agent"] ?? "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    if (u.origin !== API || !m) throw new TypeError(`The stand-in for Clover was asked for another address: ${u.origin}${u.pathname}`);
    if (state.tokens.get(call.auth) !== decodeURIComponent(m[1])) return no(401, "Unauthorized");
    if (!call.agent) return no(400, "User-Agent is required");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return no(fault.status, "fault");
    }
    return handle(init.method, call.path, u.searchParams, call.body);
  };
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  const to = (part: string, method?: string) => calls.filter((c) => c.path === part && (!method || c.method === method));
  return { fetch, calls, state, fail, to };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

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
export function makeApp(opts: { env?: Env; store?: Kv; clover?: ReturnType<typeof fakeClover>; time?: ReturnType<typeof clock>; vat?: boolean } = {}) {
  const time = opts.time ?? clock();
  const clover = opts.clover ?? fakeClover({ now: time.now, vat: opts.vat });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "clover", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: clover.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, clover, store, time, bizplug, connect };
}
