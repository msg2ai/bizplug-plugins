/**
 * The order/1 adapter for Starter Shop (DRAFT contract: the kit's contracts/order-1.md).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format, the signed offer, one order per offer). Nothing here needs a database: a connection travels sealed in
 * its token, a quote in its signed offer, an order in its id.
 *
 *   menu    the shop's active products: variants (size, colour) with their attributes, SKU, stock and photo; add-ons
 *           as an option group; `?q=` and `?category=` ask the shop's own search, and a catalog of more than 500
 *           products says `truncated`
 *   quote   every product of the basket read again (on sale, stock, price), priced line by line, signed
 *   order   host_confirms: an order the shop accepts and is paid for at pickup; bizplug_checkout: a reservation of
 *           45 minutes, paid in BizPlug's checkout, then confirmed
 */
import {
  AdapterError,
  MENU_ID,
  bad,
  cap,
  contractOffers,
  createKit,
  createOrderApp,
  fromMinor,
  hhmm,
  isOpen,
  isoSeconds,
  json,
  parseHours,
  placeOnce,
  plain,
  priceable,
  readBasket,
  readCustomer,
  readMethod,
  readOrderExtras,
  toMinor,
  unknownOrder,
  validZone,
  type AdapterModule,
  type Basket,
  type Conn,
  type Day,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, ShopClient, type Order, type Product } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  apiKey: string;
  /** Pickup hours as typed (`mon-fri 10:00-19:00`), when given. */
  hours?: string;
  /** The shortest time from now an order can be picked up. */
  leadMinutes: number;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** How an order can be placed. Take out what your system cannot do (and from the listing's `checkout`). */
const METHODS = ["host_confirms", "bizplug_checkout"];
const OFFER_MS = 10 * 60_000;
/** BizPlug's checkout page stays open about 31 minutes, and a hold that ends in under 35 is refused. */
const HOLD_MINUTES = 45;
const DEFAULT_LEAD_MINUTES = 30;
/** 5 pages of 100: the 500 items a menu may answer. */
const MAX_PAGES = 5;
const MAX_ITEMS = 500;
const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const https = (v: unknown) => (typeof v === "string" && /^https:\/\/[^\s@]+$/.test(v) && v.length <= 500 ? v : null);

/** The system's states, in order/1's (contract §7.1). A reservation is a hold; a hold cancelled or run out is released. */
const STATES: Record<Order["status"], string> = { pending: "requested", reserved: "held", paid: "confirmed", accepted: "accepted", ready: "ready", collected: "completed", declined: "declined", cancelled: "cancelled" };

type Problem = { line: number; item: string; reason: string; stock?: number };
type Line = { item: string; variant?: string; name: string; options: { id: string; name: string; price: number }[]; quantity: number; unit_price: number; total: number };

/** One product as a menu item (contract §5), or null when it is not on offer. Prices in minor units, never rounded. */
function itemOf(p: Product, currency: string) {
  const name = plain(p.title, 120);
  if (!p.active || !MENU_ID.test(p.id) || !name) return null;
  const description = plain(p.description, 1000);
  const options = p.add_ons.filter((a) => MENU_ID.test(a.id) && toMinor(a.price, currency) !== null).map((a) => ({ id: a.id, name: plain(a.name, 120), price: toMinor(a.price, currency) as number }));
  const base = {
    id: p.id,
    name,
    ...(description ? { description } : {}),
    category_ids: p.collection_ids.filter((c) => MENU_ID.test(c)),
    image_urls: p.images.map(https).filter((u): u is string => u !== null).slice(0, 5),
    option_groups: options.length ? [{ id: "add-ons", name: "Add-ons", min: 0, max: options.length, options }] : [],
  };
  const variants = p.variants
    .filter((v) => MENU_ID.test(v.id))
    .map((v) => {
      const attributes = Object.entries(v.options).map(([n, x]) => ({ name: plain(n, 60), value: plain(x, 60) })).filter((a) => a.name && a.value).slice(0, 5);
      const image = https(v.image);
      return {
        id: v.id,
        name: plain(v.title, 120) || "Variant",
        price: toMinor(v.price, currency),
        available: v.stock !== 0,
        ...(v.stock !== null ? { stock: v.stock } : {}),
        ...(v.sku ? { sku: plain(v.sku, 64) } : {}),
        ...(image ? { image_url: image } : {}),
        ...(attributes.length ? { attributes } : {}),
      };
    });
  // Sold only as one of its variants: the item's price is the lowest ("from").
  if (variants.length) {
    const prices = variants.map((v) => v.price).filter((x): x is number => x !== null);
    return { ...base, price: prices.length ? Math.min(...prices) : null, available: variants.some((v) => v.available), variant_required: true, variants };
  }
  return { ...base, price: toMinor(p.price, currency), available: p.stock !== 0, ...(p.stock !== null ? { stock: p.stock } : {}), ...(p.sku ? { sku: plain(p.sku, 64) } : {}) };
}

/**
 * A basket checked against the products as the shop has them now: each line a product on sale, the variant it needs,
 * add-ons it has, an exact price, and enough stock, counted over every line of that product or variant.
 */
function checkBasket(products: Map<string, Product | null>, basket: Basket, currency: string): { lines: Line[] } | { problems: Problem[] } {
  const problems: Problem[] = [];
  const chosen: { at: number; key: string; stock: number | null; line: Line }[] = [];
  basket.items.forEach((l, at) => {
    const no = (reason: string) => void problems.push({ line: at, item: l.item, reason });
    const p = products.get(l.item);
    if (!p || !p.active) return no("unknown_item");
    const v = l.variant ? p.variants.find((x) => x.id === l.variant) : undefined;
    if (p.variants.length && !l.variant) return no("variant_required");
    if (l.variant && !v) return no("unknown_option");
    const addOns = l.options.map((id) => p.add_ons.find((a) => a.id === id));
    if (addOns.some((a) => !a)) return no("unknown_option");
    const stock = v ? v.stock : p.stock;
    if (stock === 0) return no("sold_out");
    const unit = toMinor(v ? v.price : p.price, currency);
    const options = addOns.map((a) => ({ id: a!.id, name: plain(a!.name, 120), price: toMinor(a!.price, currency) }));
    if (unit === null || options.some((o) => o.price === null)) return no("no_price");
    const unitPrice = unit + options.reduce((s, o) => s + (o.price as number), 0);
    const name = cap(v ? `${plain(p.title, 120)} (${plain(v.title, 60)})` : plain(p.title, 120), 200);
    const line: Line = { item: l.item, ...(v ? { variant: v.id } : {}), name, options: options as Line["options"], quantity: l.quantity, unit_price: unitPrice, total: unitPrice * l.quantity };
    chosen.push({ at, key: `${l.item}/${l.variant ?? ""}`, stock, line });
  });
  const asked = new Map<string, number>();
  for (const c of chosen) asked.set(c.key, (asked.get(c.key) ?? 0) + c.line.quantity);
  for (const c of chosen) if (c.stock !== null && asked.get(c.key)! > c.stock) problems.push({ line: c.at, item: c.line.item, reason: "insufficient_stock", stock: c.stock });
  return problems.length ? { problems: problems.sort((a, b) => a.line - b.line) } : { lines: chosen.map((c) => c.line) };
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const client = (conn: { apiKey: string }) => new ShopClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);
  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  /** order/1 §2 (stay/1 §10 `fields`): the business's API key, checked with the shop system before a token is made. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const apiKey = text("api_key");
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Shop API key is required.");
    const hours = text("pickup_hours");
    if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 10:00-19:00; sat 10:00-14:00");
    const lead = text("lead_minutes") ? Number(text("lead_minutes")) : DEFAULT_LEAD_MINUTES;
    if (!Number.isInteger(lead) || lead < 0 || lead > 7 * 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most a week.");
    const shop = await client({ apiKey }).shop().catch((e) => Promise.reject(e instanceof AdapterError && e.code === "unauthorized" ? bad("Starter Shop does not know this API key.") : e));
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(shop.currency)) throw bad(`This shop's prices are in ${plain(shop.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!validZone(shop.timezone)) throw bad("This shop has no time zone set in Starter Shop.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey, ...(hours ? { hours } : {}), leadMinutes: lead };
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Starter Shop: ${plain(shop.name, 80)}`, 120) });
  }

  /** §1: the Test button. It asks the shop system, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const shop = await client(conn).shop();
    return json(200, { ok: true, label: cap(`Starter Shop: ${plain(shop.name, 80)}`, 120), billing: { state: "free" } });
  }

  /** §4: who the business is, where it is, when an order can be picked up. */
  async function location(conn: Connected) {
    const shop = await client(conn).shop();
    const hours = hoursOf(conn);
    const a = shop.address ?? {};
    const address = Object.fromEntries(["line1", "line2", "city", "postal_code"].map((k) => [k, plain(a[k], 120)]).filter(([, v]) => v));
    if (typeof a.country === "string" && /^[A-Z]{2}$/.test(a.country)) address.country = a.country;
    return json(200, {
      id: plain(shop.id, 64) || "shop",
      name: plain(shop.name, 120),
      currency: shop.currency,
      timezone: shop.timezone,
      ...(Object.keys(address).length ? { address } : {}),
      ...(shop.phone ? { phone: plain(shop.phone, 40) } : {}),
      ...(hours ? { hours: DAYS.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  /** §5: the catalog, or what the shop's own search finds for `q` and `category`; at most 500 items. */
  async function menu(conn: Connected, url: URL) {
    const q = (url.searchParams.get("q") ?? "").trim();
    const category = (url.searchParams.get("category") ?? "").trim();
    if (q.length > 100) throw bad("q is longer than 100 characters.");
    if (category && !MENU_ID.test(category)) throw bad("category must be a category id from /v1/menu.");
    const c = client(conn);
    const [shop, collections] = await Promise.all([c.shop(), c.collections()]);
    const items = [];
    let page: number | null = 1;
    for (let read = 0; page !== null && read < MAX_PAGES && items.length < MAX_ITEMS; read++) {
      const r: { products: Product[]; next: number | null } = await c.products(page, { ...(q ? { q } : {}), ...(category ? { category } : {}) });
      items.push(...r.products.map((p) => itemOf(p, shop.currency)).filter((i) => i !== null));
      page = r.next;
    }
    const used = new Set(items.flatMap((i) => i.category_ids));
    const categories = collections.filter((k) => MENU_ID.test(k.id) && used.has(k.id)).map((k) => ({ id: k.id, name: plain(k.title, 120) || "Collection" })).slice(0, 100);
    const truncated = page !== null || items.length > MAX_ITEMS;
    return json(200, { currency: shop.currency, minor_unit: true, prices_include_tax: shop.prices_include_tax, categories, items: items.slice(0, MAX_ITEMS), ...(truncated ? { truncated: true } : {}) });
  }

  /** When the order can be picked up (ms), or why not: before the lead time, or outside the pickup hours. */
  function readyAt(conn: Connected, when: string, timeZone: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = kit.now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    return hours && !isOpen(hours, at, timeZone) ? { reason: "closed" } : { at };
  }

  /** The basket's products as the shop has them now, checked and priced. */
  async function priced(conn: Connected, basket: Basket, currency: string) {
    const ids = [...new Set(basket.items.map((l) => l.item))];
    const found = await Promise.all(ids.map((id) => client(conn).product(id)));
    return checkBasket(new Map(ids.map((id, i) => [id, found[i]])), basket, currency);
  }

  /** §6: the binding price of one basket, signed. Nothing is written: what /v1/order needs again is in the offer. */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, kit.now());
    const unavailable = (problems: Problem[] | { reason: string }[]) => json(200, { state: "unavailable", problems });
    if (basket.fulfilment.type !== "pickup") return unavailable([{ reason: "fulfilment_not_offered" }]);
    const shop = await client(conn).shop();
    const time = readyAt(conn, basket.fulfilment.when, shop.timezone);
    if ("reason" in time) return unavailable([{ reason: time.reason }]);
    // Where your system adds tax at checkout, ask it for the tax here (as the Shopify adapter does); never guess it.
    if (!shop.prices_include_tax) return json(200, { state: "unknown", reason: "This shop adds tax at checkout, which this adapter does not price." });
    const checked = await priced(conn, basket, shop.currency);
    if ("problems" in checked) return unavailable(checked.problems);
    const subtotal = checked.lines.reduce((s, l) => s + l.total, 0);
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: checked.lines,
      price: { currency: shop.currency, minor_unit: true, exact: true, tax_included: true, subtotal, charges: [], discounts: [], taxes: [], total: subtotal },
      fulfilment: { ...basket.fulfilment, ready_at: isoSeconds(time.at) },
      ordering: { methods: METHODS },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** §7: places a signed quote, once: a repeat answers what the first call answered. */
  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, key } = offers.read(conn, body.offer);
    const basket = readBasket(body, kit.now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const price = offer.price as { total: number; currency: string };
    const ready = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const hold = method === "bizplug_checkout";
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        let made: Order;
        try {
          made = await client(conn).createOrder({
            lines: basket.items.map((l, i) => ({ product_id: l.item, ...(l.variant ? { variant_id: l.variant } : {}), add_on_ids: l.options, quantity: l.quantity, ...(extras.lineNotes[i] ? { note: extras.lineNotes[i] } : {}) })),
            customer,
            pickup_at: isoSeconds(Math.max(Number.isNaN(ready) ? 0 : ready, kit.now())),
            note: cap(["Placed through BizPlug.", extras.note].filter(Boolean).join("\n"), 1000),
            status: hold ? "reserved" : "pending",
            ...(hold ? { reserve_minutes: HOLD_MINUTES } : {}),
          });
        } catch (e) {
          // Nothing was made: the claim is given back (once.ts), and the customer is asked to quote again.
          if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "Something in the basket sold out since the quote; ask for a new one.");
          throw e;
        }
        // The signed total is what the customer was told: an order the shop prices otherwise is withdrawn.
        if (toMinor(made.total, price.currency) !== price.total) {
          await client(conn).cancel(made.id);
          throw new AdapterError("unavailable", "The shop's prices changed since the quote; ask for a new one.");
        }
        // The order id: the system's own id and the signed total, tagged for this connection. Nobody else's token opens it.
        const id = kit.refs.mint(conn, method, [made.id, price.total, price.currency]);
        return hold ? { state: "held", id, hold_until: isoSeconds(Date.parse(made.reserved_until!)) } : { state: "requested", id };
      },
    });
    return json(200, answer);
  }

  /** What an order id names. Only an id this adapter made for this connection opens. */
  function orderOf(conn: Connected, id: string) {
    for (const method of METHODS) {
      const parts = kit.refs.open(conn, method, id);
      if (parts) return { method, orderId: parts[0], total: Number(parts[1]), currency: parts[2] };
    }
    throw unknownOrder();
  }
  const notFound = (e: unknown) => (e instanceof Refused && e.answered === 404 ? unknownOrder() : e);

  /** §7.1: where the order stands, as the shop system says it. */
  async function orderState(conn: Connected, id: string) {
    const o = orderOf(conn, id);
    const r = await client(conn).order(o.orderId).catch((e) => Promise.reject(notFound(e)));
    const over = r.status === "reserved" && Date.parse(r.reserved_until!) <= kit.now();
    const state = over || (r.status === "cancelled" && o.method === "bizplug_checkout") ? "released" : STATES[r.status];
    const updated = Date.parse(r.updated_at ?? "");
    return json(200, { id, state, ...(Number.isNaN(updated) ? {} : { updated_at: isoSeconds(updated) }) });
  }

  /** §7, bizplug_checkout: BizPlug charged the signed total. It repeats the call until it answers, so paying is idempotent. */
  async function confirm(conn: Connected, id: string, body: Record<string, unknown>) {
    const o = orderOf(conn, id);
    if (o.method !== "bizplug_checkout") throw unknownOrder();
    const p = body.payment && typeof body.payment === "object" ? (body.payment as Record<string, unknown>) : {};
    if (p.amount !== o.total || p.currency !== o.currency) throw bad("The payment is not the amount that was quoted.");
    const reference = plain(p.reference, 200);
    if (!reference) throw bad("payment.reference is required.");
    const r = await client(conn)
      .pay(o.orderId, { reference, amount: fromMinor(o.total, o.currency) })
      .catch((e) => Promise.reject(e instanceof Refused && e.answered === 409 ? new AdapterError("unavailable", "The reservation was over before the payment.") : notFound(e)));
    if (r.status !== "paid") throw new AdapterError("upstream_unavailable", "Starter Shop did not record the payment.");
    return json(200, { state: "confirmed", order_reference: r.id });
  }

  /** §7.2: releases a hold, or withdraws a request the shop has not accepted. */
  async function cancel(conn: Connected, id: string) {
    const o = orderOf(conn, id);
    const done = json(200, { state: o.method === "bizplug_checkout" ? "released" : "cancelled" });
    try {
      await client(conn).cancel(o.orderId);
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "The shop has already accepted or been paid for this order; contact the shop.");
      // Already gone is withdrawn.
      if (!(e instanceof Refused && e.answered === 404)) throw e;
    }
    return done;
  }

  const handle = createOrderApp<Connection>(kit, { connect, status, location, menu, quote, order, orderState, confirm, cancel });
  return { handle, cfg, kit, contract: "order/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
