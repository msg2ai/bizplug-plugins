/**
 * The order/1 adapter for Shopify (DRAFT contract: ../../kit/contracts/order-1.md), for shops of every order industry
 * BizPlug has (retail, fashion, electronics, furniture, beauty, grocery, florists...).
 *
 *   menu    products(query: "status:active") with their variants and collections (GraphQL Admin API), mapped by
 *           catalog.ts; `?q=` and `?category=` search Shopify itself, so a large catalog is never read whole
 *   quote   the basket checked against the products as Shopify has them now (nodes by id: status, availableForSale,
 *           inventory, price), then priced by Shopify itself (draftOrderCalculate, which creates nothing): its tax,
 *           included or added as the shop is set up, is what the offer signs
 *   order   host_confirms: draftOrderCreate, a draft order the shop sees under Orders > Drafts, tagged
 *           `bizplug-<offer key>` so a retry finds it; its items are held in stock for `reserve_hours`. The shop
 *           confirms it by completing the draft ("Mark as paid" or "payment due later") and takes payment in store
 *   state   draftOrder(id) and the order it became; cancel: draftOrderDelete while it is still a draft
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id. Only an access token from the client credentials grant is kept, sealed in the store, for its 24 hours.
 */
import { AdapterError, bad, cap, contractOffers, createKit, createOrderApp, hhmm, isOpen, json, local, parseHours, placeOnce, readBasket, readCustomer, readMethod, readOrderExtras, toMinor, unknownOrder, type AdapterModule, type Basket, type Conn, type Day, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { checkBasket, menuOf, type Line } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { connectStore, readFields, type Connection } from "./connection.ts";
import { gid, numericId, PAGE, Q, ShopifyClient, ShopifyError, type TokenCache, type Auth, type SCalculated, type SDraft, type SProduct, type SVariant, type UserError } from "./shopify.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["host_confirms"];
/** The menu is read again after this long (only the one without a search). */
const MENU_TTL_MS = 5 * 60_000;
const MAX_CACHED = 2_000;
/** Pages of 25 products: the menu without a search, and a search. */
const MENU_PAGES = 4;
const SEARCH_PAGES = 2;
const OFFER_MS = 10 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** What a customer typed, as Shopify's search syntax reads it: words only, no field names or operators. */
export const searchWords = (q: string) =>
  q
    .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !/^(AND|OR|NOT)$/i.test(w))
    .slice(0, 8)
    .join(" ")
    .slice(0, 100);

export function createShopifyOrders(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "shopify", tokenPrefix: "shp" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const tokenKey = (key: string) => `token:${key}`;
  const tokens: TokenCache = {
    get: (key) => kit.secrets.get(tokenKey(key)),
    set: (key, token, ttlMs) => kit.secrets.set(tokenKey(key), token, ttlMs),
    forget: (key) => kit.store.delete(tokenKey(key)),
  };
  const cache = new Map<string, { at: number; menu: ReturnType<typeof menuOf> & { truncated: boolean } }>();
  const clientFor = (shop: string, auth: Auth) => new ShopifyClient(shop, auth, cfg.apiVersion, kit.fetch, tokens, auth.kind === "client" ? kit.secrets.name(shop, auth.clientId, auth.clientSecret) : "");
  const client = (conn: Connected) => clientFor(conn.shop, conn.auth);

  /** A Shopify refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => {
    if (!(e instanceof ShopifyError)) return e;
    if (e.code === "ACCESS_DENIED") return new AdapterError("unauthorized", "The Shopify app lacks an access scope it needs (read_products, read_inventory, write_draft_orders, read_orders); add it in Shopify and connect again.");
    return new AdapterError("upstream_unavailable", `Shopify refused the request (${e.message}).`);
  };
  const call = async <T>(conn: Connected, query: string, variables: Record<string, unknown> = {}) => {
    try {
      return await client(conn).gql<T>(query, variables);
    } catch (e) {
      throw upstream(e);
    }
  };

  async function readMenu(conn: Connected, search: { q?: string; category?: string } = {}) {
    const searching = Boolean(search.q || search.category);
    const hit = searching ? null : cache.get(conn.id);
    if (hit && now() - hit.at < MENU_TTL_MS && now() >= hit.at) return hit.menu;
    const query = ["status:active", search.category ? `collection_id:${search.category}` : "", search.q ? searchWords(search.q) : ""].filter(Boolean).join(" ");
    const products: SProduct[] = [];
    let after: string | null = null;
    let more = false;
    for (let page = 0; page < (searching ? SEARCH_PAGES : MENU_PAGES); page++) {
      const r: { products?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: SProduct[] } } = await call(conn, Q.products, { first: PAGE, after, query });
      const nodes = r.products?.nodes;
      if (!Array.isArray(nodes)) throw new AdapterError("upstream_unavailable", "Shopify's products were not in the documented form.");
      products.push(...nodes);
      more = r.products?.pageInfo?.hasNextPage === true;
      after = r.products?.pageInfo?.endCursor ?? null;
      if (!more || !after) break;
    }
    // A product with more variants than one page holds is listed with the first ones: the quote reads any of them.
    const menu = { ...menuOf(products, conn.currency), truncated: more || products.some((p) => (p.variantsCount?.count ?? 0) > (p.variants?.nodes?.length ?? 0)) };
    if (!searching) {
      cache.delete(conn.id);
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
      cache.set(conn.id, { at: now(), menu });
    }
    return menu;
  }

  async function status(conn: Connected) {
    const r = await call<{ shop?: { name?: string }; productsCount?: { count?: number } }>(conn, Q.count);
    const items = Number.isInteger(r.productsCount?.count) ? (r.productsCount!.count as number) : 0;
    return json(200, { ok: true, label: cap(`Shopify: ${r.shop?.name ?? conn.name} (${items} products)`, 120), items, billing: { state: "free" } });
  }

  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function location(conn: Connected) {
    const hours = hoursOf(conn);
    const days: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const a = conn.address;
    const address = Object.fromEntries(Object.entries({ line1: a.line1, line2: a.line2, city: a.city, postal_code: a.postal_code, country: a.country }).filter(([, v]) => v));
    return json(200, {
      id: conn.shop,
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
    if (category && !/^\d{1,20}$/.test(category)) throw bad("category must be a category id from /v1/menu.");
    const m = await readMenu(conn, { ...(q ? { q } : {}), ...(category ? { category } : {}) });
    return json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: conn.taxesIncluded, categories: m.categories, items: m.items, ...(m.truncated ? { truncated: true } : {}) });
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

  /** The basket's products and variants as Shopify has them now, checked and priced line by line. */
  async function checked(conn: Connected, basket: Basket) {
    const ids = [...new Set([...basket.items.map((l) => gid("Product", l.item)), ...basket.items.filter((l) => l.variant).map((l) => gid("ProductVariant", l.variant!))])];
    // A basket's ids are the menu's numbers; anything else is no product of this store.
    if (basket.items.some((l) => !/^\d{1,20}$/.test(l.item) || (l.variant && !/^\d{1,20}$/.test(l.variant)))) return checkBasket([], basket, conn.currency);
    const r = await call<{ nodes?: (SProduct | SVariant | null)[] }>(conn, Q.basket, { ids });
    return checkBasket(Array.isArray(r.nodes) ? r.nodes : [], basket, conn.currency);
  }

  /** Where Shopify taxes a pickup: the shop's own address, with the customer's name when there is one. */
  function pickupAddress(conn: Connected, customer?: { name: string; phone?: string }) {
    const a = conn.address;
    if (!a.line1 || !a.city || !a.country) return undefined;
    const [first, ...rest] = (customer?.name ?? "").split(" ");
    return {
      address1: a.line1,
      ...(a.line2 ? { address2: a.line2 } : {}),
      city: a.city,
      ...(a.postal_code ? { zip: a.postal_code } : {}),
      ...(a.province ? { provinceCode: a.province } : {}),
      countryCode: a.country,
      ...(customer ? { firstName: first, lastName: rest.join(" ") || first } : {}),
    };
  }

  /** The draft order Shopify calculates and makes: the variants, the shop's address for tax, a free pickup line. */
  function draftInput(conn: Connected, lines: Line[], customer?: { name: string; phone?: string }) {
    const address = pickupAddress(conn, customer);
    return {
      lineItems: lines.map((l) => ({ variantId: l.variantGid, quantity: l.quantity })),
      acceptAutomaticDiscounts: false,
      shippingLine: { title: "Pickup in store", priceWithCurrency: { amount: "0", currencyCode: conn.currency } },
      ...(address ? { shippingAddress: address } : {}),
    };
  }

  /** Shopify's calculation as the offer's price, or why it cannot be signed: every figure exact, and adding up. */
  function priceOf(conn: Connected, calc: SCalculated | null | undefined, subtotal: number): { price: Record<string, unknown> } | { reason: string } {
    const money = (b: { shopMoney?: { amount?: string; currencyCode?: string } } | undefined) => (b?.shopMoney?.currencyCode === conn.currency ? toMinor(b.shopMoney.amount, conn.currency) : null);
    if (!calc) return { reason: "Shopify did not calculate the order." };
    const [sub, tax, discounts, shipping, total] = [calc.subtotalPriceSet, calc.totalTaxSet, calc.totalDiscountsSet, calc.totalShippingPriceSet, calc.totalPriceSet].map(money);
    if (sub === null || tax === null || discounts === null || shipping === null || total === null) return { reason: "Shopify's figures could not be read exactly." };
    if (sub !== subtotal || discounts !== 0 || shipping !== 0) return { reason: "Shopify priced the basket differently from its products; ask again shortly." };
    const included = calc.taxesIncluded === true;
    if (total !== (included ? sub : sub + tax)) return { reason: "Shopify's total does not add up from its parts." };
    const groups = new Map<string, { label: string; rate?: number; amount: number }>();
    let summed = 0;
    for (const t of calc.taxLines ?? []) {
      const amount = money(t.priceSet);
      if (amount === null) return { reason: "Shopify's tax could not be read exactly." };
      const rate = typeof t.ratePercentage === "number" && Number.isFinite(t.ratePercentage) ? t.ratePercentage : undefined;
      const label = cap(String(t.title ?? "Tax").replace(/[\u0000-\u001f]/g, " ").trim() || "Tax", 60);
      const k = `${label}|${rate ?? ""}`;
      const g = groups.get(k) ?? { label: rate !== undefined ? `${label} ${rate}%` : label, ...(rate !== undefined ? { rate } : {}), amount: 0 };
      g.amount += amount;
      summed += amount;
      groups.set(k, g);
    }
    // An added tax is part of the signed total: when Shopify's lines do not add up to its total tax, its total is shown alone.
    const taxes = !tax && !summed ? [] : summed === tax ? [...groups.values()].map((g) => ({ ...g, included })) : [{ label: "Tax", amount: tax, included }];
    return { price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: included, subtotal: sub, charges: [], discounts: [], taxes, total } };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const priced = await checked(conn, basket);
    if (!priced.ok) return json(200, { state: "unavailable", problems: priced.problems });
    let calc: { draftOrderCalculate?: { calculatedDraftOrder?: SCalculated | null; userErrors?: UserError[] } };
    try {
      calc = await client(conn).gql(Q.calculate, { input: draftInput(conn, priced.lines) });
    } catch (e) {
      if (e instanceof ShopifyError) return json(200, { state: "unknown", reason: cap(`Shopify did not calculate the order (${e.message}).`, 200) });
      throw e;
    }
    const errors = calc.draftOrderCalculate?.userErrors ?? [];
    if (errors.length) return json(200, { state: "unknown", reason: cap(`Shopify did not calculate the order (${errors[0].message ?? "refused"}).`, 200) });
    const p = priceOf(conn, calc.draftOrderCalculate?.calculatedDraftOrder, priced.subtotal);
    if ("reason" in p) return json(200, { state: "unknown", reason: p.reason });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ variantGid: _v, ...l }) => l),
      price: p.price,
      fulfilment: { ...basket.fulfilment, ready_at: iso(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  const draftId = (conn: Connected, d: SDraft) => {
    const n = numericId(d.id);
    if (!n) throw new AdapterError("upstream_unavailable", "Shopify's draft order had no id.");
    return kit.refs.mint(conn, "order", [n]);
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
    const tag = `bizplug-${key}`;
    const totalOf = (d: SDraft) => (d.totalPriceSet?.shopMoney?.currencyCode === conn.currency ? toMinor(d.totalPriceSet.shopMoney.amount, conn.currency) : null);
    const takeBack = async (d: SDraft): Promise<never> => {
      const r = await call<{ draftOrderDelete?: { deletedId?: string | null } }>(conn, Q.remove, { input: { id: d.id } });
      // Not taken back: the claim is kept for a while (once.ts), and the retry tries again.
      if (!r.draftOrderDelete?.deletedId) throw new AdapterError("upstream_unavailable", "Shopify did not take back a draft order at another total; try again shortly.");
      throw new AdapterError("unavailable", "The shop's prices or taxes changed since the quote; ask for a new one.");
    };
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A draft an earlier attempt made (its answer lost on the way) is found by its tag, not made twice.
        const found = await call<{ draftOrders?: { nodes?: SDraft[] } }>(conn, Q.find, { query: `tag:"${tag}"` });
        const earlier = (found.draftOrders?.nodes ?? []).find((d) => (d.tags ?? []).includes(tag));
        if (earlier) {
          // One left at another total (its taking back failed) is never answered as this order.
          if (totalOf(earlier) === signedTotal) return { state: "requested", id: draftId(conn, earlier) };
          await takeBack(earlier);
        }
        // Still on sale and in stock: else nothing is made and the customer is asked to quote again.
        const priced = await checked(conn, basket);
        if (!priced.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        const ready = Number.isNaN(signedReady) ? now() + conn.leadMinutes * 60_000 : Math.max(signedReady, now());
        const at = local(ready, conn.timeZone);
        const input = {
          ...draftInput(conn, priced.lines, customer),
          lineItems: priced.lines.map((l, i) => ({ variantId: l.variantGid, quantity: l.quantity, ...(extras.lineNotes[i] ? { customAttributes: [{ key: "Note", value: extras.lineNotes[i] }] } : {}) })),
          email: customer.email,
          note: cap([`Pickup ${at.date} ${hhmm(at.minutes)} (${conn.timeZone}), placed through BizPlug: the customer pays in store.`, extras.note, customer.phone ? `Phone: ${customer.phone}` : ""].filter(Boolean).join("\n"), 1000),
          tags: ["bizplug", tag],
          customAttributes: [
            { key: "bizplug_offer", value: key },
            { key: "Pickup", value: iso(ready) },
            ...(customer.phone ? [{ key: "Phone", value: customer.phone }] : []),
          ],
          ...(conn.reserveHours ? { reserveInventoryUntil: iso(now() + conn.reserveHours * 3_600_000) } : {}),
        };
        let made: { draftOrderCreate?: { draftOrder?: SDraft | null; userErrors?: UserError[] } };
        try {
          made = await client(conn).gql(Q.create, { input });
        } catch (e) {
          // A GraphQL error is answered before anything is made.
          if (e instanceof ShopifyError) throw bad(`Shopify refused the order (${e.message}).`);
          throw e;
        }
        const errors = made.draftOrderCreate?.userErrors ?? [];
        if (errors.length) throw bad(`Shopify refused the order (${cap(String(errors[0].message ?? "refused"), 160)}).`);
        const draft = made.draftOrderCreate?.draftOrder;
        if (!draft) throw new AdapterError("upstream_unavailable", "Shopify's answer to the order had no draft order.");
        // The signed total is what the customer was told: a draft Shopify prices otherwise is taken back.
        if (totalOf(draft) !== signedTotal) await takeBack(draft);
        return { state: "requested", id: draftId(conn, draft) };
      },
    });
    return json(200, answer);
  }

  async function draftOf(conn: Connected, id: string): Promise<SDraft | null> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    const r = await call<{ draftOrder?: SDraft | null }>(conn, Q.draft, { id: gid("DraftOrder", String(parts[0])) });
    return r.draftOrder ?? null;
  }

  /**
   * The draft and the order it became, in order/1's states: a draft is a request the shop has not confirmed yet; a
   * completed draft is an order (accepted), fulfilled once picked up (completed), or cancelled; a draft deleted is
   * cancelled.
   */
  const stateOf = (d: SDraft | null) => {
    if (!d) return "cancelled";
    if (d.status !== "COMPLETED") return "requested";
    if (d.order?.cancelledAt) return "cancelled";
    return d.order?.displayFulfillmentStatus === "FULFILLED" ? "completed" : "accepted";
  };

  async function orderState(conn: Connected, id: string) {
    const d = await draftOf(conn, id);
    const updated = d?.order?.updatedAt ?? d?.updatedAt;
    return json(200, { id, state: stateOf(d), ...(updated && !Number.isNaN(Date.parse(updated)) ? { updated_at: iso(Date.parse(updated)) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const d = await draftOf(conn, id);
    const state = stateOf(d);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The shop has already confirmed this order; contact the shop to change it.");
    const r = await call<{ draftOrderDelete?: { deletedId?: string | null; userErrors?: UserError[] } }>(conn, Q.remove, { input: { id: d!.id } });
    if (!r.draftOrderDelete?.deletedId) throw new AdapterError("unavailable", "Shopify did not withdraw the draft order; contact the shop.");
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, {
    async connect(body) {
      const fields = readFields(body);
      const id = kit.tokens.newId();
      const store = await connectStore(fields, clientFor);
      const conn: Connected = { id, ...fields, ...store };
      const m = await readMenu(conn);
      if (!m.items.length) throw bad("This Shopify store has no active product to offer.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Shopify: ${store.name} (${conn.currency}, prices ${store.taxesIncluded ? "include" : "exclude"} tax)`, 120) });
    },
    async disconnected(conn) {
      cache.delete(conn.id);
      if (conn.auth.kind === "client") await tokens.forget(kit.secrets.name(conn.shop, conn.auth.clientId, conn.auth.clientSecret)).catch(() => undefined);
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
export const shopify: AdapterModule = { id: "shopify", create: (env, deps) => createShopifyOrders(env, deps) };
