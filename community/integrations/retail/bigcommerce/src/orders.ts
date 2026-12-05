/**
 * The order/1 adapter for BigCommerce (DRAFT contract: ../../kit/contracts/order-1.md), for shops of every order
 * industry BizPlug has (retail, fashion, electronics, furniture, beauty, grocery, florists...).
 *
 *   menu    GET /v3/catalog/products (visible, with variants, images, modifiers and bulk pricing rules), named
 *           categories from /v3/catalog/trees/categories, mapped by catalog.ts; `?q=` is BigCommerce's own keyword
 *           search and `?category=` its `categories:in`, so a large catalog is never read whole
 *   quote   the basket's products read again (price, availability, stock, modifiers), priced here line by line. Only
 *           for a store whose prices are entered with tax: the total is then the prices themselves. A store whose
 *           prices exclude tax answers `unknown` (README: why there is no local tax here)
 *   order   host_confirms: POST /v2/orders, an order in "Awaiting Payment" billed to the pickup location's address,
 *           marked `external_order_id: bizplug-<offer key>` so a retry finds it; BigCommerce prices it itself, and an
 *           order at another total than the signed one is archived at once. The shop takes payment at pickup
 *   state   GET /v2/orders/{id}; cancel: status "Cancelled" while it still awaits payment
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id.
 */
import { AdapterError, bad, cap, contractOffers, createKit, createOrderApp, hhmm, isOpen, json, local, parseHours, placeOnce, readBasket, readCustomer, readMethod, readOrderExtras, toMinor, unknownOrder, type AdapterModule, type Basket, type Conn, type Day, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { checkBasket, MAX_ITEMS, menuOf, publicItem, type Category, type Line, type MenuItem } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { connectStore, readFields, type Connection } from "./connection.ts";
import { BigCommerceClient, BigCommerceError, type BCategory, type BOrder, type BProduct } from "./bigcommerce.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["host_confirms"];
/** The menu is read again after this long (only the one without a search). */
const MENU_TTL_MS = 5 * 60_000;
const MAX_CACHED = 2_000;
/** BigCommerce answers at most 10 products a page when modifiers are included: pages read side by side. */
const PAGE = 10;
const MENU_PAGES = 10;
const SEARCH_PAGES = 5;
const OFFER_MS = 10 * 60_000;
const INCLUDE = "include=variants,images,modifiers,bulk_pricing_rules";

/** BigCommerce's order statuses (GET /v2/order_statuses), in order/1's states. */
const STATES: Record<number, string> = {
  0: "requested", // Incomplete
  1: "requested", // Pending
  7: "requested", // Awaiting Payment: as this adapter places it
  11: "accepted", // Awaiting Fulfillment
  9: "accepted", // Awaiting Shipment
  12: "accepted", // Manual Verification Required
  3: "accepted", // Partially Shipped
  13: "accepted", // Disputed
  14: "accepted", // Partially Refunded
  8: "ready", // Awaiting Pickup
  2: "completed", // Shipped
  10: "completed", // Completed
  5: "cancelled", // Cancelled
  4: "cancelled", // Refunded
  6: "declined", // Declined
};
const AWAITING_PAYMENT = 7;
const CANCELLED = 5;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** What a customer typed, as a keyword search: words only. */
export const searchWords = (q: string) =>
  q
    .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .join(" ")
    .slice(0, 100);

export function createBigCommerceOrders(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "bigcommerce", tokenPrefix: "big" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  type Menu = { categories: Category[]; items: MenuItem[]; truncated: boolean };
  const cache = new Map<string, { at: number; menu: Menu }>();
  const clientFor = (hash: string, token: string) => new BigCommerceClient(cfg.api, hash, token, kit.fetch);
  const client = (conn: Connected) => clientFor(conn.hash, conn.token);

  /** A BigCommerce refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => (e instanceof BigCommerceError ? new AdapterError("upstream_unavailable", `BigCommerce refused the request (${e.status}: ${e.message}).`) : e);
  const call = async <T>(conn: Connected, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => {
    try {
      return await client(conn).call<T>(method, path, body);
    } catch (e) {
      throw upstream(e);
    }
  };

  /** Products, every page asked side by side once the first says how many there are. */
  async function products(conn: Connected, filter: string, maxPages: number): Promise<{ rows: BProduct[]; more: boolean }> {
    const c = client(conn);
    const path = (page: number) => `/v3/catalog/products?${filter}&${INCLUDE}&limit=${PAGE}&page=${page}`;
    try {
      const first = await c.page<BProduct>(path(1));
      const last = Math.min(first.pages, maxPages);
      const rest = await Promise.all(Array.from({ length: Math.max(0, last - 1) }, (_, i) => c.page<BProduct>(path(i + 2))));
      return { rows: [first, ...rest].flatMap((p) => p.rows), more: first.pages > maxPages };
    } catch (e) {
      throw upstream(e);
    }
  }

  async function categories(conn: Connected, ids: string[]): Promise<BCategory[]> {
    if (!ids.length) return [];
    const out: BCategory[] = [];
    // At most 100 ids an address, as the menu has at most 100 categories.
    for (let i = 0; i < Math.min(ids.length, 300); i += 100) {
      const r = await client(conn).page<BCategory>(`/v3/catalog/trees/categories?category_id:in=${ids.slice(i, i + 100).join(",")}&limit=250`).catch((e) => Promise.reject(upstream(e)));
      out.push(...r.rows);
    }
    return out;
  }

  async function readMenu(conn: Connected, search: { q?: string; category?: string } = {}): Promise<Menu> {
    const searching = Boolean(search.q || search.category);
    const hit = searching ? null : cache.get(conn.id);
    if (hit && now() - hit.at < MENU_TTL_MS && now() >= hit.at) return hit.menu;
    const filter = ["is_visible=true", "type=physical", "sort=name", search.q ? `keyword=${encodeURIComponent(searchWords(search.q))}` : "", search.category ? `categories:in=${search.category}` : ""].filter(Boolean).join("&");
    const read = await products(conn, filter, searching ? SEARCH_PAGES : MENU_PAGES);
    const ids = [...new Set(read.rows.flatMap((p) => p.categories ?? []).filter((c) => Number.isInteger(c)).map(String))];
    const m = menuOf(read.rows, await categories(conn, ids), conn.currency);
    const menu = { ...m, truncated: read.more || m.items.length >= MAX_ITEMS };
    if (!searching) {
      cache.delete(conn.id);
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
      cache.set(conn.id, { at: now(), menu });
    }
    return menu;
  }

  async function status(conn: Connected) {
    const first = await call<{ meta?: { pagination?: { total?: number } } }>(conn, "GET", "/v3/catalog/products?is_visible=true&type=physical&limit=1&include_fields=name");
    const items = Number.isInteger(first?.meta?.pagination?.total) ? (first!.meta!.pagination!.total as number) : 0;
    return json(200, { ok: true, label: cap(`BigCommerce: ${conn.name} (${items} products)`, 120), items, billing: { state: "free" } });
  }

  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function location(conn: Connected) {
    const hours = hoursOf(conn);
    const days: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const a = conn.address;
    const address = Object.fromEntries(Object.entries({ line1: a.line1, line2: a.line2, city: a.city, postal_code: a.postal_code, country: a.country }).filter(([, v]) => v));
    return json(200, {
      id: `${conn.hash}:${conn.locationId}`,
      name: conn.name,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(Object.keys(address).length ? { address } : {}),
      ...(a.phone ? { phone: a.phone } : {}),
      ...(conn.website ? { website: conn.website } : {}),
      ...(hours ? { hours: days.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  async function menu(conn: Connected, url: URL) {
    const q = (url.searchParams.get("q") ?? "").trim();
    const category = (url.searchParams.get("category") ?? "").trim();
    if (q.length > 100) throw bad("q is longer than 100 characters.");
    if (category && !/^\d{1,12}$/.test(category)) throw bad("category must be a category id from /v1/menu.");
    const m = await readMenu(conn, { ...(q && searchWords(q) ? { q } : {}), ...(category ? { category } : {}) });
    return json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: conn.taxIncluded, categories: m.categories, items: m.items.map(publicItem), ...(m.truncated ? { truncated: true } : {}) });
  }

  /** When the order is wanted (ms), or the reason it cannot be: before the lead time, or outside the pickup hours. */
  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    if (hours && !isOpen(hours, at, conn.timeZone)) return { reason: "closed" };
    return { at };
  }

  /** The basket's products as BigCommerce has them now, checked and priced line by line. */
  async function checked(conn: Connected, basket: Basket) {
    // A basket's ids are the menu's numbers; anything else is no product of this store.
    const numeric = basket.items.every((l) => /^\d{1,12}$/.test(l.item) && (!l.variant || /^\d{1,12}$/.test(l.variant)));
    const ids = numeric ? [...new Set(basket.items.map((l) => l.item))] : [];
    const rows: BProduct[] = [];
    for (let i = 0; i < ids.length; i += 50) rows.push(...(await products(conn, `id:in=${ids.slice(i, i + 50).join(",")}`, 5)).rows);
    return checkBasket(rows, basket, conn.currency);
  }

  /** Whether the store's prices are still entered with tax (a setting the merchant may change at any time). */
  async function stillTaxIncluded(conn: Connected) {
    const s = await call<{ is_price_entered_with_tax?: boolean; currency?: string }>(conn, "GET", "/v2/store");
    return s?.is_price_entered_with_tax === true && s.currency === conn.currency;
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const priced = await checked(conn, basket);
    if (!priced.ok) return json(200, { state: "unavailable", problems: priced.problems });
    if (!(await stillTaxIncluded(conn))) return json(200, { state: "unknown", reason: "This store's prices are entered without tax: the tax BigCommerce adds is not worked out here, so no exact total can be signed." });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ productId: _p, variantId: _v, chosen: _c, ...l }) => l),
      // Prices entered with tax: what the customer pays is the prices. The tax in them is BigCommerce's to state.
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: true, subtotal: priced.subtotal, charges: [], discounts: [], taxes: [], total: priced.subtotal },
      fulfilment: { ...basket.fulfilment, ready_at: iso(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  const orderRef = (conn: Connected, o: BOrder) => {
    if (!Number.isInteger(o?.id)) throw new AdapterError("upstream_unavailable", "BigCommerce's order had no id.");
    return kit.refs.mint(conn, "order", [o.id]);
  };
  const totalOf = (conn: Connected, o: BOrder) => ((o.default_currency_code ?? o.currency_code) === conn.currency ? toMinor(o.total_inc_tax, conn.currency) : null);

  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket: Basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const signedReady = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const mark = `bizplug-${key}`;
    const archive = async (o: BOrder): Promise<never> => {
      try {
        await client(conn).call("DELETE", `/v2/orders/${o.id}`);
      } catch {
        // Not archived: the claim is kept for a while (once.ts), and the retry archives it.
        throw new AdapterError("upstream_unavailable", "BigCommerce did not archive an order at another total; try again shortly.");
      }
      throw new AdapterError("unavailable", "The shop's prices changed since the quote; ask for a new one.");
    };
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // An order an earlier attempt made (its answer lost on the way) is found by its mark, not made twice.
        const found = (await call<BOrder[]>(conn, "GET", `/v2/orders?external_order_id=${encodeURIComponent(mark)}&limit=5`)) ?? [];
        const earlier = (Array.isArray(found) ? found : []).find((o) => o.external_order_id === mark && !o.is_deleted);
        if (earlier) {
          // One left at another total (its archiving failed) is never answered as this order.
          if (totalOf(conn, earlier) === signedTotal) return { state: "requested", id: orderRef(conn, earlier) };
          await archive(earlier);
        }
        // Still on sale, in stock, at the signed price, with tax still in the prices: else nothing is made.
        const priced = await checked(conn, basket);
        if (!priced.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        if (priced.subtotal !== signedTotal || !(await stillTaxIncluded(conn))) throw new AdapterError("unavailable", "The shop's prices changed since the quote; ask for a new one.");
        const ready = Number.isNaN(signedReady) ? now() + conn.leadMinutes * 60_000 : Math.max(signedReady, now());
        const at = local(ready, conn.timeZone);
        const a = conn.address;
        const [first, ...rest] = customer.name.split(" ");
        const input = {
          status_id: AWAITING_PAYMENT,
          customer_id: 0,
          external_source: "Chat (BizPlug)",
          external_order_id: mark,
          billing_address: {
            first_name: first,
            last_name: rest.join(" ") || first,
            ...(a.line1 ? { street_1: a.line1 } : {}),
            ...(a.line2 ? { street_2: a.line2 } : {}),
            ...(a.city ? { city: a.city } : {}),
            ...(a.state ? { state: a.state } : {}),
            zip: a.postal_code,
            ...(conn.countryName ? { country: conn.countryName } : {}),
            ...(a.country ? { country_iso2: a.country } : {}),
            email: customer.email,
            ...(customer.phone ? { phone: customer.phone } : {}),
          },
          products: priced.lines.map((l: Line) => ({
            product_id: l.productId,
            quantity: l.quantity,
            ...(l.variantId !== undefined ? { variant_id: l.variantId } : {}),
            ...(l.chosen.length ? { product_options: l.chosen.map((c) => ({ id: c.modifierId, value: String(c.valueId) })) } : {}),
          })),
          ...(extras.note ? { customer_message: cap(extras.note, 500) } : {}),
          staff_notes: cap(
            [
              `Pickup ${at.date} ${hhmm(at.minutes)} (${conn.timeZone}) at location ${conn.locationId}, placed through BizPlug: the customer pays at pickup.`,
              ...priced.lines.map((l, i) => (extras.lineNotes[i] ? `${l.name}: ${extras.lineNotes[i]}` : "")),
              customer.phone ? `Phone: ${customer.phone}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            1000,
          ),
        };
        let made: BOrder | null;
        try {
          made = await client(conn).call<BOrder>("POST", "/v2/orders", input);
        } catch (e) {
          // 400/422: BigCommerce refused the order as written, so certainly made nothing.
          if (e instanceof BigCommerceError && (e.status === 400 || e.status === 422)) throw bad(`BigCommerce refused the order (${e.message}).`);
          throw upstream(e);
        }
        if (!made || !Number.isInteger(made.id)) throw new AdapterError("upstream_unavailable", "BigCommerce's answer to the order had no order.");
        // The signed total is what the customer was told: an order BigCommerce prices otherwise is archived.
        if (totalOf(conn, made) !== signedTotal) await archive(made);
        return { state: "requested", id: orderRef(conn, made) };
      },
    });
    return json(200, answer);
  }

  async function orderOf(conn: Connected, id: string): Promise<BOrder | null> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    try {
      return await client(conn).call<BOrder>("GET", `/v2/orders/${Number(parts[0])}`);
    } catch (e) {
      if (e instanceof BigCommerceError && e.status === 404) return null;
      throw upstream(e);
    }
  }

  /** An archived or missing order is cancelled; otherwise its status, as STATES maps it. */
  const stateOf = (o: BOrder | null) => (!o || o.is_deleted ? "cancelled" : (STATES[o.status_id ?? -1] ?? "accepted"));

  async function orderState(conn: Connected, id: string) {
    const o = await orderOf(conn, id);
    const updated = o?.date_modified ? Date.parse(o.date_modified) : NaN;
    return json(200, { id, state: stateOf(o), ...(!Number.isNaN(updated) ? { updated_at: iso(updated) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const o = await orderOf(conn, id);
    const state = stateOf(o);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The shop has already taken this order; contact the shop to change it.");
    const r = await call<BOrder>(conn, "PUT", `/v2/orders/${o!.id}`, { status_id: CANCELLED });
    if (r?.status_id !== CANCELLED) throw new AdapterError("unavailable", "BigCommerce did not cancel the order; contact the shop.");
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, {
    async connect(body) {
      const fields = readFields(body);
      const store = await connectStore(fields, clientFor(fields.hash, fields.token));
      const conn: Connected = { id: kit.tokens.newId(), hash: fields.hash, token: fields.token, leadMinutes: fields.leadMinutes, ...store };
      const m = await readMenu(conn).catch((e: unknown) => {
        if (e instanceof AdapterError && e.code === "unauthorized") throw bad(e.message);
        throw e;
      });
      if (!m.items.length) throw bad("This BigCommerce store has no visible physical product to offer.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`BigCommerce: ${store.name} (${conn.currency}, prices ${store.taxIncluded ? "include" : "exclude"} tax)`, 120) });
    },
    disconnected: (conn) => void cache.delete(conn.id),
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
export const bigcommerce: AdapterModule = { id: "bigcommerce", create: (env, deps) => createBigCommerceOrders(env, deps) };
