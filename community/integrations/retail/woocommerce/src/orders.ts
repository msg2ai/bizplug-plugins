/**
 * The order/1 adapter for WooCommerce (DRAFT contract: ../../kit/contracts/order-1.md), for shops of every order
 * industry BizPlug has (retail, fashion, electronics, furniture, beauty, grocery, florists...).
 *
 *   menu    GET /products (published, by title, a page of 100; `?q=` and `?category=` search WooCommerce itself),
 *           /products/{id}/variations for variable products, /products/categories; mapped by catalog.ts
 *   quote   the basket checked against the products as WooCommerce has them now (GET /products/{id} and its
 *           variations), priced here from the store's own settings and tax rates (/settings/general, /settings/tax,
 *           /taxes) for a pickup at the store's address (tax.ts), signed
 *   order   host_confirms: POST /orders as `pending` with `set_paid: false`, the customer as billing contact, a
 *           "Pickup in store" shipping line (local_pickup, 0.00) and `meta_data` bizplug_offer = the offer's key, so
 *           a retry finds it. Its total must be the signed one, else it is deleted and nothing is ordered; then it is
 *           moved to `on-hold` (the default: WooCommerce reduces stock and emails the shop) for the shop to confirm
 *   state   GET /orders/{id}; cancel: status `cancelled` (stock given back) while pending or on hold
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id.
 */
import { AdapterError, bad, cap, contractOffers, createKit, createOrderApp, hhmm, isOpen, json, loadKitConfig, local, minorDigits, parseHours, placeOnce, priceable, readBasket, readCustomer, readMethod, readOrderExtras, toMinor, unknownOrder, type AdapterModule, type Basket, type Conn, type Day, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { checkBasket, menuOf, priceOf, storeOf, type Line, type Store } from "./catalog.ts";
import { openStore, readFields, systemLookup, type Connection, type Lookup } from "./connection.ts";
import type { WooRate } from "./tax.ts";
import { WooClient, WooError, type WCategory, type WOrder, type WProduct, type WSetting, type WVariation } from "./woo.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; lookup?: Lookup };

const METHODS = ["host_confirms"];
const MENU_TTL_MS = 5 * 60_000;
const QUOTE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
const PAGE = 100;
/** Variations read side by side for the menu. */
const PARALLEL = 8;
const OFFER_MS = 10 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Minor units as the decimal text WooCommerce takes ("0.00" in USD, "0" in JPY). */
const decimal = (minor: number, currency: string) => {
  const d = minorDigits(currency);
  const s = String(Math.abs(minor)).padStart(d + 1, "0");
  return `${minor < 0 ? "-" : ""}${d ? `${s.slice(0, -d)}.${s.slice(-d)}` : s}`;
};

/** Runs `f` over `xs`, `n` at a time. */
async function inBatches<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < xs.length; i += n) out.push(...(await Promise.all(xs.slice(i, i + n).map(f))));
  return out;
}

export function createWooOrders(env: Env, deps: Deps = {}) {
  const cfg = loadKitConfig(env, { id: "woocommerce", tokenPrefix: "woo" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const lookup = deps.lookup ?? systemLookup;
  const stores = new Map<string, { at: number; store: Store }>();
  const menus = new Map<string, { at: number; menu: ReturnType<typeof menuOf> & { truncated: boolean } }>();
  const client = (conn: Connected) => new WooClient(conn.store, conn.auth, kit.fetch);
  const remember = <V>(map: Map<string, V>, k: string, v: V) => {
    map.delete(k);
    if (map.size >= MAX_CACHED) map.delete(map.keys().next().value!);
    map.set(k, v);
  };

  /** A WooCommerce refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => (e instanceof WooError ? new AdapterError("upstream_unavailable", `WooCommerce refused the request (${e.status}${e.code ? ` ${e.code}` : ""}).`) : e);
  const get = async <T>(conn: Connected, path: string, query: Record<string, string> = {}) => {
    try {
      return await client(conn).call<T>("GET", path, query);
    } catch (e) {
      throw upstream(e);
    }
  };

  /** The store's settings and tax rates (read again after `maxAge`). */
  async function storeInfo(conn: Connected, maxAge = MENU_TTL_MS, general?: WSetting[]): Promise<Store> {
    const hit = stores.get(conn.id);
    if (!general && hit && now() - hit.at < maxAge && now() >= hit.at) return hit.store;
    const [g, tax] = await Promise.all([general ? Promise.resolve(general) : get<WSetting[]>(conn, "/settings/general").then((r) => r.body), get<WSetting[]>(conn, "/settings/tax").then((r) => r.body)]);
    if (!Array.isArray(g) || !Array.isArray(tax)) throw new AdapterError("upstream_unavailable", "WooCommerce's settings were not in the documented form.");
    let rates: WooRate[] = [];
    if (storeOf(g, tax, []).calcTaxes) {
      for (let page = 1; page <= 3; page++) {
        const r = await get<WooRate[]>(conn, "/taxes", { per_page: String(PAGE), page: String(page) });
        if (!Array.isArray(r.body)) throw new AdapterError("upstream_unavailable", "WooCommerce's tax rates were not in the documented form.");
        rates.push(...r.body);
        if (page >= r.pages) break;
      }
    } else rates = [];
    const store = storeOf(g, tax, rates);
    remember(stores, conn.id, { at: now(), store });
    return store;
  }

  async function readMenu(conn: Connected, search: { q?: string; category?: string } = {}) {
    const searching = Boolean(search.q || search.category);
    const hit = searching ? null : menus.get(conn.id);
    if (hit && now() - hit.at < MENU_TTL_MS && now() >= hit.at) return hit.menu;
    const store = await storeInfo(conn);
    const query = { status: "publish", per_page: String(PAGE), page: "1", orderby: "title", order: "asc", ...(search.q ? { search: search.q } : {}), ...(search.category ? { category: search.category } : {}) };
    const [list, cats] = await Promise.all([get<WProduct[]>(conn, "/products", query), get<WCategory[]>(conn, "/products/categories", { per_page: String(PAGE), hide_empty: "true" })]);
    if (!Array.isArray(list.body)) throw new AdapterError("upstream_unavailable", "WooCommerce's products were not in the documented form.");
    const products = await inBatches(list.body, PARALLEL, async (product) => {
      if (product.type !== "variable") return { product, variations: [] as WVariation[] };
      const v = await get<WVariation[]>(conn, `/products/${product.id}/variations`, { per_page: String(PAGE) });
      return { product, variations: Array.isArray(v.body) ? v.body : [] };
    });
    const menu = { ...menuOf(products, Array.isArray(cats.body) ? cats.body : [], store), truncated: list.pages > 1 || list.body.some((p) => (p.variations?.length ?? 0) > PAGE) };
    if (!searching) remember(menus, conn.id, { at: now(), menu });
    return menu;
  }

  async function status(conn: Connected) {
    // One product a page: the number of pages is the number of products.
    const r = await get<WProduct[]>(conn, "/products", { status: "publish", per_page: "1" });
    const items = Array.isArray(r.body) && r.body.length ? r.pages : 0;
    return json(200, { ok: true, label: cap(`WooCommerce: ${conn.name} (${items} products)`, 120), items, billing: { state: "free" } });
  }

  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function location(conn: Connected) {
    const store = await storeInfo(conn);
    const hours = hoursOf(conn);
    const days: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const b = store.base;
    const address = Object.fromEntries(Object.entries({ line1: b.line1, line2: b.line2, city: b.city, postal_code: b.postcode, country: /^[A-Z]{2}$/.test(b.country) ? b.country : "" }).filter(([, v]) => v));
    return json(200, {
      id: new URL(conn.store).host,
      name: conn.name,
      currency: store.currency,
      timezone: conn.timeZone,
      ...(Object.keys(address).length ? { address } : {}),
      website: conn.store,
      ...(hours ? { hours: days.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  async function menu(conn: Connected, url: URL) {
    const q = (url.searchParams.get("q") ?? "").replace(/[\u0000-\u001f]/g, " ").trim();
    const category = (url.searchParams.get("category") ?? "").trim();
    if (q.length > 100) throw bad("q is longer than 100 characters.");
    if (category && !/^\d{1,20}$/.test(category)) throw bad("category must be a category id from /v1/menu.");
    const store = await storeInfo(conn);
    if (!priceable(store.currency)) throw new AdapterError("upstream_unavailable", `The store's currency (${store.currency || "none"}) cannot be priced exactly.`);
    const m = await readMenu(conn, { ...(q ? { q } : {}), ...(category ? { category } : {}) });
    return json(200, { currency: store.currency, minor_unit: true, prices_include_tax: !store.calcTaxes || store.pricesIncludeTax, categories: m.categories, items: m.items, ...(m.truncated ? { truncated: true } : {}) });
  }

  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    if (hours && !isOpen(hours, at, conn.timeZone)) return { reason: "closed" };
    return { at };
  }

  /** The basket's products and variations as WooCommerce has them now (a 404 is "no such product"). */
  async function checked(conn: Connected, basket: Basket, store: Store) {
    const one = async <T>(path: string): Promise<T | null> => {
      try {
        return (await client(conn).call<T>("GET", path)).body;
      } catch (e) {
        if (e instanceof WooError && (e.status === 404 || e.status === 400)) return null;
        throw upstream(e);
      }
    };
    const numeric = (x: string) => /^\d{1,20}$/.test(x);
    const productIds = [...new Set(basket.items.map((l) => l.item).filter(numeric))];
    const variationIds = [...new Set(basket.items.filter((l) => l.variant && numeric(l.item) && numeric(l.variant)).map((l) => `${l.item}/${l.variant}`))];
    const [ps, vs] = await Promise.all([Promise.all(productIds.map((id) => one<WProduct>(`/products/${id}`))), Promise.all(variationIds.map((k) => one<WVariation>(`/products/${k.replace("/", "/variations/")}`)))]);
    return checkBasket(new Map(productIds.map((id, i) => [id, ps[i]])), new Map(variationIds.map((k, i) => [k, vs[i]])), basket, store);
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const store = await storeInfo(conn, QUOTE_FRESH_MS);
    if (!priceable(store.currency)) return json(200, { state: "unknown", reason: `The store's currency (${store.currency || "none"}) cannot be priced exactly.` });
    const priced = await checked(conn, basket, store);
    if (!priced.ok) return json(200, { state: "unavailable", problems: priced.problems });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ productId: _p, variationId: _v, rates: _r, ...l }) => l),
      price: priceOf(store, priced.lines, priced.subtotal),
      fulfilment: { ...basket.fulfilment, ready_at: iso(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** The order WooCommerce is sent: pending, unpaid, the customer as billing contact, picked up in store. */
  function orderOf(conn: Connected, store: Store, lines: Line[], notes: string[], extras: { note: string; customer: { name: string; email: string; phone?: string }; key: string; ready: number }) {
    const [first, ...rest] = extras.customer.name.split(" ");
    const at = local(extras.ready, conn.timeZone);
    return {
      status: "pending",
      set_paid: false,
      currency: store.currency,
      payment_method: "",
      payment_method_title: "Pay in store",
      customer_note: cap([`Pickup ${at.date} ${hhmm(at.minutes)} (${conn.timeZone}), placed through BizPlug: the customer pays in store.`, extras.note].filter(Boolean).join("\n"), 1000),
      billing: { first_name: first, last_name: rest.join(" "), email: extras.customer.email, ...(extras.customer.phone ? { phone: extras.customer.phone } : {}) },
      line_items: lines.map((l, i) => ({ product_id: l.productId, ...(l.variationId ? { variation_id: l.variationId } : {}), quantity: l.quantity, ...(notes[i] ? { meta_data: [{ key: "Note", value: notes[i] }] } : {}) })),
      shipping_lines: [{ method_id: "local_pickup", method_title: "Pickup in store", total: decimal(0, store.currency) }],
      meta_data: [
        { key: "bizplug_offer", value: extras.key },
        { key: "bizplug_pickup_at", value: iso(extras.ready) },
      ],
    };
  }

  const orderId = (conn: Connected, o: WOrder) => {
    if (!Number.isInteger(o?.id)) throw new AdapterError("upstream_unavailable", "WooCommerce's answer to the order had no order id.");
    return kit.refs.mint(conn, "order", [o.id]);
  };

  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket: Basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const signedReady = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const made = Date.parse(String(offer.generated_at));
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const store = await storeInfo(conn, 0);
        const dp = String(minorDigits(store.currency));
        const write = async <T>(m: "POST" | "PUT" | "DELETE", path: string, query: Record<string, string>, payload?: unknown) => {
          try {
            return (await c.call<T>(m, path, query, payload)).body;
          } catch (e) {
            // A 400 is WooCommerce refusing the order as written: certainly nothing was made.
            if (e instanceof WooError && e.status === 400) throw bad(`WooCommerce refused the order (${e.message}).`);
            throw upstream(e);
          }
        };
        const totalOf = (o: WOrder) => (o.currency === store.currency ? toMinor(o.total, store.currency) : null);
        /** Pending, at the signed total: moved on to the status the shop chose. At another total: deleted. */
        const settle = async (o: WOrder) => {
          if (totalOf(o) !== signedTotal) {
            await write("DELETE", `/orders/${o.id}`, { force: "true" });
            throw new AdapterError("unavailable", "The shop's prices or taxes changed since the quote; ask for a new one.");
          }
          if (o.status === "pending" && conn.orderStatus === "on-hold") await write("PUT", `/orders/${o.id}`, { dp }, { status: "on-hold" });
          return { state: "requested", id: orderId(conn, o) };
        };
        // An order an earlier attempt made (its answer lost on the way) is found by its mark, not made twice.
        const since = new Date((Number.isNaN(made) ? now() - 15 * 60_000 : made) - 60_000).toISOString().slice(0, 19);
        const found = await get<WOrder[]>(conn, "/orders", { search: customer.email, after: since, dates_are_gmt: "true", per_page: "20", dp });
        const earlier = (Array.isArray(found.body) ? found.body : []).find((o) => (o.meta_data ?? []).some((m) => m.key === "bizplug_offer" && m.value === key));
        if (earlier && earlier.status !== "trash") return settle(earlier);
        // Still on sale and in stock: else nothing is made and the customer is asked to quote again.
        const priced = await checked(conn, basket, store);
        if (!priced.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        const ready = Number.isNaN(signedReady) ? now() + conn.leadMinutes * 60_000 : Math.max(signedReady, now());
        const o = await write<WOrder>("POST", "/orders", { dp }, orderOf(conn, store, priced.lines, extras.lineNotes, { note: extras.note, customer, key, ready }));
        if (!o || !Number.isInteger(o.id)) throw new AdapterError("upstream_unavailable", "WooCommerce's answer to the order had no order id.");
        return settle(o);
      },
    });
    return json(200, answer);
  }

  async function orderOfId(conn: Connected, id: string): Promise<WOrder | null> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    try {
      return (await client(conn).call<WOrder>("GET", `/orders/${Number(parts[0])}`)).body;
    } catch (e) {
      if (e instanceof WooError && e.status === 404) return null;
      throw upstream(e);
    }
  }

  /** WooCommerce's order statuses in order/1's: the shop has not taken it (pending, on-hold), has (processing), done. */
  const stateOf = (o: WOrder | null) => {
    switch (o?.status) {
      case "pending":
      case "on-hold":
      case "checkout-draft":
        return "requested";
      case "processing":
        return "accepted";
      case "completed":
        return "completed";
      case "failed":
        return "declined";
      default:
        // cancelled, refunded, trash, or gone.
        return "cancelled";
    }
  };

  async function orderState(conn: Connected, id: string) {
    const o = await orderOfId(conn, id);
    const updated = o?.date_modified_gmt;
    const at = updated ? Date.parse(/Z$/.test(updated) ? updated : `${updated}Z`) : NaN;
    return json(200, { id, state: stateOf(o), ...(!Number.isNaN(at) ? { updated_at: iso(at) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const o = await orderOfId(conn, id);
    const state = stateOf(o);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The shop has already taken this order; contact the shop to change it.");
    try {
      await client(conn).call("PUT", `/orders/${o!.id}`, {}, { status: "cancelled" });
    } catch (e) {
      if (!(e instanceof WooError && e.status === 404)) throw upstream(e);
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, {
    async connect(body) {
      const fields = readFields(body, cfg.local);
      const opened = await openStore(fields, { fetch: kit.fetch, lookup, local: cfg.local });
      const conn: Connected = { id: kit.tokens.newId(), store: fields.store, auth: opened.auth, name: opened.name, timeZone: opened.timeZone, orderStatus: fields.orderStatus, ...(fields.hours ? { hours: fields.hours } : {}), leadMinutes: fields.leadMinutes };
      let store: Store;
      try {
        store = await storeInfo(conn, 0, opened.general);
      } catch (e) {
        if (e instanceof AdapterError && e.code === "unauthorized") throw bad("WooCommerce refused this API key for the tax settings (it needs Read/Write).");
        throw e;
      }
      if (!priceable(store.currency)) throw bad(`The store's currency (${store.currency || "none"}) cannot be priced exactly here.`);
      const m = await readMenu(conn);
      if (!m.items.length) throw bad("This WooCommerce store has no published product to offer.");
      const tax = !store.calcTaxes ? "no tax" : `prices ${store.pricesIncludeTax ? "include" : "exclude"} tax`;
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`WooCommerce: ${conn.name} (${store.currency}, ${tax})`, 120) });
    },
    disconnected(conn) {
      stores.delete(conn.id);
      menus.delete(conn.id);
    },
    status,
    location,
    menu,
    quote,
    order,
    orderState,
    cancel,
  });
  return { handle, cfg, kit, contract: "order/1" };
}

/** The order/1 adapter as a server runs it (../../../kit/src/server.ts). */
export const woocommerce: AdapterModule = { id: "woocommerce", create: (env, deps) => createWooOrders(env, deps) };
