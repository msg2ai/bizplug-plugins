/**
 * The order/1 adapter for Clover (DRAFT contract: the kit's contracts/order-1.md).
 *
 *   menu    GET /items (expanded with categories, modifier groups and tax rates), /categories, /modifier_groups:
 *           items not hidden on the Register, fixed prices in cents, modifier groups as option groups
 *   quote   priced line by line from the menu, then the same cart asked of Clover's own checkout
 *           (POST /atomic_order/checkouts, which creates nothing): Clover's tax and total are signed, and only when
 *           they agree exactly with the lines (else `unknown`)
 *   order   host_confirms: POST /atomic_order/orders with the connection's order type, titled with the offer's mark;
 *           the order shows on the merchant's Clover devices, open and unpaid, and the restaurant takes payment there
 *   state   GET /orders/{id}; cancel: DELETE /orders/{id} while it is unpaid
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id. bizplug_checkout is not offered (README: Not built).
 */
import {
  AdapterError,
  MENU_ID,
  bad,
  cap,
  contractOffers,
  createKit,
  createOrderApp,
  hhmm,
  isOpen,
  isoSeconds,
  json,
  localTime,
  minorDigits,
  parseHours,
  placeOnce,
  plain,
  priceable,
  readBasket,
  readCustomer,
  readMethod,
  readOrderExtras,
  unknownOrder,
  validZone,
  type AdapterModule,
  type Basket,
  type Conn,
  type Day,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { REGIONS, loadConfig } from "./config.ts";
import { CloverClient, Refused, type Category, type Item, type ModifierGroup, type Order, type OrderCart, type OrderType } from "./system.ts";

/** A connection: what the merchant gave and what Clover said of it, sealed inside the token BizPlug holds. */
export type Connection = {
  merchantId: string;
  token: string;
  /** na, eu, la or sandbox: which Clover API answers for this merchant. */
  region: string;
  name: string;
  currency: string;
  timeZone: string;
  /** Clover's `vat` property: item prices include VAT. */
  vat: boolean;
  /** The order type an order is created with (Clover requires one). */
  orderTypeId: string;
  /** Pickup hours as typed (`mon-fri 11:00-21:00`), when given. */
  hours?: string;
  /** The shortest time from now an order can be picked up. */
  leadMinutes: number;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["host_confirms"];
const OFFER_MS = 10 * 60_000;
const DEFAULT_LEAD_MINUTES = 20;
const MENU_TTL_MS = 5 * 60_000;
const QUOTE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_ITEMS = 500;
/** Clover has no quantity on a line item: a basket is sent as one line item per unit, at most this many. */
const MAX_UNITS = 200;
const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
/** An order type that means "picked up by the customer", by its label or system type. */
const PICKUP_TYPE = /take.?out|take.?away|pick.?up|to.?go|collect|asporto/i;

export type MenuOption = { id: string; name: string; price: number; default: false };
export type MenuGroup = { id: string; name: string; min: number; max: number; options: MenuOption[] };
export type MenuItem = { id: string; name: string; category_ids: string[]; price: number | null; tax_rate?: number; image_urls: string[]; available: boolean; sku?: string; option_groups: MenuGroup[]; unpriced?: true };
export type Menu = { categories: { id: string; name: string }[]; items: MenuItem[] };

/** A tax rate in Clover's units (100% is 10,000,000) as a percentage, when the item has exactly one percentage rate. */
export function taxRateOf(item: Item): number | undefined {
  if (item.taxRates.length !== 1) return undefined;
  const t = item.taxRates[0];
  if (typeof t.rate !== "number" || t.rate < 0 || (t.taxAmount ?? 0) !== 0) return undefined;
  return t.rate / 100_000;
}

/** Clover's inventory as an order/1 menu. Prices are Clover's cents as they are; nothing is rounded. */
export function mapMenu(items: Item[], categories: Category[], groups: ModifierGroup[]): Menu {
  const cats = new Map(categories.filter((c) => !c.deleted && MENU_ID.test(c.id)).map((c) => [c.id, c]));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const mapped = items
    .filter((i) => !i.hidden && MENU_ID.test(i.id) && plain(i.name, 120))
    .map((i): MenuItem & { order: number } => {
      // A variable price (set at the till) or a price per unit (by weight) is not an exact price for quantity 1.
      const price = (i.priceType ?? "FIXED") === "FIXED" && Number.isSafeInteger(i.price) && (i.price as number) >= 0 ? (i.price as number) : null;
      let unpriced = false;
      const option_groups = i.modifierGroups.flatMap((ref): MenuGroup[] => {
        const g = groupById.get(ref.id);
        if (!g || !MENU_ID.test(g.id)) return [];
        const options = g.modifiers.filter((m) => m.available !== false && MENU_ID.test(m.id) && plain(m.name, 120)).map((m) => ({ id: m.id, name: plain(m.name, 120), price: m.price ?? 0, default: false as const }));
        const min = Math.max(0, g.minRequired ?? 0);
        if (min > options.length) unpriced = true;
        if (!options.length) return [];
        const max = g.maxAllowed && g.maxAllowed > 0 ? Math.min(g.maxAllowed, options.length) : options.length;
        return [{ id: g.id, name: plain(g.name, 120) || "Options", min: Math.min(min, max), max, options }];
      });
      const tax = taxRateOf(i);
      const catIds = i.categories.map((c) => c.id).filter((id) => cats.has(id));
      const order = Math.min(...catIds.map((id) => cats.get(id)!.sortOrder ?? 1e9), 1e9);
      return {
        id: i.id,
        name: plain(i.name, 120),
        category_ids: catIds,
        price,
        ...(tax !== undefined ? { tax_rate: tax } : {}),
        image_urls: [],
        available: i.available !== false && !unpriced,
        ...(i.sku ? { sku: plain(i.sku, 64) } : {}),
        option_groups,
        ...(unpriced ? { unpriced: true as const } : {}),
        order,
      };
    })
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .slice(0, MAX_ITEMS)
    .map(({ order: _o, ...i }) => i);
  const used = new Set(mapped.flatMap((i) => i.category_ids));
  const categoryList = [...cats.values()]
    .filter((c) => used.has(c.id))
    .sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9))
    .slice(0, 100)
    .map((c) => ({ id: c.id, name: plain(c.name, 120) || "Menu" }));
  return { categories: categoryList, items: mapped };
}

type Problem = { line: number; item: string; reason: string };
export type Line = { item: string; name: string; options: { id: string; name: string; price: number }[]; quantity: number; unit_price: number; total: number; tax_rate?: number };

/** A basket priced from the menu line by line, or the problems that stop it. Clover items here have no variants. */
export function priceBasket(menu: Menu, basket: Basket): { lines: Line[]; subtotal: number } | { problems: Problem[] } {
  const problems: Problem[] = [];
  const lines: Line[] = [];
  basket.items.forEach((l, line) => {
    const no = (reason: string) => void problems.push({ line, item: l.item, reason });
    const it = menu.items.find((i) => i.id === l.item);
    if (!it) return no("unknown_item");
    if (it.unpriced) return no("no_price");
    if (!it.available) return no("sold_out");
    if (l.variant) return no("unknown_option");
    const all = it.option_groups.flatMap((g) => g.options);
    const chosen = l.options.map((id) => all.find((o) => o.id === id));
    if (chosen.some((o) => !o)) return no("unknown_option");
    for (const g of it.option_groups) {
      const n = chosen.filter((o) => g.options.includes(o!)).length;
      if (n > g.max) return no("too_many_options");
      if (n < g.min) return no("options_required");
    }
    if (it.price === null) return no("no_price");
    const unit = it.price + chosen.reduce((s, o) => s + o!.price, 0);
    if (unit < 0) return no("no_price");
    lines.push({ item: it.id, name: it.name, options: chosen.map((o) => ({ id: o!.id, name: o!.name, price: o!.price })), quantity: l.quantity, unit_price: unit, total: unit * l.quantity, ...(it.tax_rate !== undefined ? { tax_rate: it.tax_rate } : {}) });
  });
  return problems.length ? { problems } : { lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}

/** The order type orders are made with: the one named, else a pickup type, else the merchant's default. */
export function chooseOrderType(types: OrderType[], wanted: string): OrderType | null {
  const live = types.filter((t) => !t.isDeleted);
  if (wanted) return live.find((t) => t.id === wanted || (t.label ?? "").toLowerCase() === wanted.toLowerCase()) ?? null;
  const shown = live.filter((t) => !t.isHidden);
  return shown.find((t) => PICKUP_TYPE.test(`${t.label ?? ""} ${t.systemOrderTypeId ?? ""}`)) ?? shown.find((t) => t.isDefault) ?? null;
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; menu: Menu }>();
  const client = (c: { region: string; merchantId: string; token: string }) => new CloverClient({ api: cfg.api(c.region), fetch: kit.fetch }, c.merchantId, c.token);
  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function menuOf(conn: Connected, maxAge = MENU_TTL_MS): Promise<Menu> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.menu;
    const c = client(conn);
    const [items, categories, groups] = await Promise.all([c.items(), c.categories(), c.modifierGroups()]);
    const menu = mapMenu(items, categories, groups);
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), menu });
    return menu;
  }

  /** order/1 §2 (stay/1 §10 `fields`): the merchant id and API token, checked with Clover before a token is made. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const merchantId = text("merchant_id").toUpperCase();
    if (!/^[A-Z0-9]{8,20}$/.test(merchantId)) throw bad("merchant_id must be your Clover merchant ID (13 letters and digits, in the Clover Dashboard's address or under Account & Setup).");
    const token = text("api_token");
    // Printable characters only: the token goes into a request header.
    if (!token || token.length > 512 || /[^\x21-\x7e]/.test(token)) throw bad("A Clover API token is required.");
    const region = text("region") || "na";
    if (!(region in REGIONS)) throw bad(`region must be one of ${Object.keys(REGIONS).join(", ")}.`);
    const hours = text("pickup_hours");
    if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 11:00-21:00; sat 12:00-22:00");
    const lead = text("lead_minutes") ? Number(text("lead_minutes")) : DEFAULT_LEAD_MINUTES;
    if (!Number.isInteger(lead) || lead < 0 || lead > 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 1440.");
    const wantedType = text("order_type");
    if (wantedType.length > 60) throw bad("order_type is longer than 60 characters.");
    const c = client({ region, merchantId, token });
    let merchant, props, types;
    try {
      [merchant, props, types] = await Promise.all([c.merchant(), c.properties(), c.orderTypes()]);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Clover refused this API token for this merchant (or the token lacks a permission: merchant, inventory and orders read, orders write).");
      if (e instanceof Refused) throw bad(`Clover did not open this merchant (${e.answered}); check the merchant ID and the region.`);
      throw e;
    }
    const currency = String(props.defaultCurrency ?? "").toUpperCase();
    // Clover's amounts are cents: only a currency with two decimals is passed on as Clover states it.
    if (!priceable(currency) || minorDigits(currency) !== 2) throw bad(`This merchant's currency (${plain(currency, 10) || "none"}) cannot be priced exactly here.`);
    if (!props.timezone || !validZone(props.timezone)) throw bad("This merchant has no time zone set in Clover.");
    const type = chooseOrderType(types, wantedType);
    if (!type) throw bad(wantedType ? `Clover has no order type "${plain(wantedType, 60)}" for this merchant.` : "Set up an order type for pickup orders in Clover (Setup > Order Types), or name one in order_type.");
    const conn: Connected = { id: kit.tokens.newId(), merchantId, token, region, name: plain(merchant.name, 80) || merchantId, currency, timeZone: props.timezone, vat: props.vat === true, orderTypeId: type.id, ...(hours ? { hours } : {}), leadMinutes: lead };
    const menu = await menuOf(conn, 0);
    if (!menu.items.length) throw bad("This Clover merchant has no item to offer.");
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Clover: ${conn.name} (${menu.items.length} items, order type ${plain(type.label, 30) || type.id})`, 120) });
  }

  /** §1: the Test button. It asks Clover, so a token that stopped working shows here (401). */
  async function status(conn: Connected) {
    const merchant = await client(conn).merchant();
    const menu = await menuOf(conn, 0);
    return json(200, { ok: true, label: cap(`Clover: ${plain(merchant.name, 80) || conn.name} (${menu.items.length} items)`, 120), items: menu.items.length, billing: { state: "free" } });
  }

  /** §4: who the merchant is, where, and when an order can be picked up. */
  async function location(conn: Connected) {
    const a = await client(conn).address();
    const address = Object.fromEntries(
      [
        ["line1", plain(a.address1, 120)],
        ["line2", plain(a.address2, 120)],
        ["city", plain(a.city, 120)],
        ["postal_code", plain(a.zip, 20)],
        ["country", /^[A-Z]{2}$/.test(a.country ?? "") ? (a.country as string) : ""],
      ].filter(([, v]) => v),
    );
    const hours = hoursOf(conn);
    return json(200, {
      id: conn.merchantId,
      name: conn.name,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(Object.keys(address).length ? { address } : {}),
      ...(hours ? { hours: DAYS.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  /** §5: the menu (a restaurant's menu is answered whole; `q` and `category` are left to BizPlug). */
  async function menu(conn: Connected) {
    const m = await menuOf(conn);
    return json(200, {
      currency: conn.currency,
      minor_unit: true,
      prices_include_tax: conn.vat,
      categories: m.categories,
      items: m.items.map(({ unpriced: _u, ...i }) => i),
    });
  }

  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    return hours && !isOpen(hours, at, conn.timeZone) ? { reason: "closed" } : { at };
  }

  /** The cart Clover is sent for a basket: one line item per unit (Clover has no quantity on a line). */
  function cartOf(conn: Connected, basket: Basket, more: { lineNotes?: string[]; title?: string; note?: string } = {}): OrderCart {
    const lineItems = basket.items.flatMap((l, i) =>
      Array.from({ length: l.quantity }, () => ({
        item: { id: l.item },
        ...(more.lineNotes?.[i] ? { note: more.lineNotes[i] } : {}),
        ...(l.options.length ? { modifications: l.options.map((id) => ({ modifier: { id } })) } : {}),
      })),
    );
    return { lineItems, orderType: { id: conn.orderTypeId }, currency: conn.currency, ...(more.title ? { title: more.title } : {}), ...(more.note ? { note: more.note } : {}) };
  }

  /** Clover's own totals for a basket priced here, or why they cannot be signed: they must agree to the cent. */
  async function cloverPrice(conn: Connected, basket: Basket, subtotal: number) {
    const t = await client(conn).checkout(cartOf(conn, basket));
    const additive = conn.vat ? 0 : t.totalTaxAmount;
    if (t.isVat !== conn.vat || t.subtotal !== subtotal || t.total !== subtotal + additive || t.totalTaxAmount < 0) return null;
    const named = t.taxSummaries.filter((s) => typeof s.amount === "number");
    const sum = named.reduce((s, x) => s + (x.amount as number), 0);
    const taxes = t.totalTaxAmount === 0 ? [] : sum === t.totalTaxAmount && named.length ? named.map((s) => ({ label: plain(s.name, 60) || (conn.vat ? "VAT" : "Tax"), amount: s.amount as number, included: conn.vat })) : [{ label: conn.vat ? "VAT" : "Tax", amount: t.totalTaxAmount, included: conn.vat }];
    return { total: t.total, taxes };
  }

  /** §6: the binding price of one basket, signed. Nothing is written in Clover. */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    const unavailable = (problems: unknown[]) => json(200, { state: "unavailable", problems });
    if (basket.fulfilment.type !== "pickup") return unavailable([{ reason: "fulfilment_not_offered" }]);
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return unavailable([{ reason: time.reason }]);
    const priced = priceBasket(await menuOf(conn, QUOTE_FRESH_MS), basket);
    if ("problems" in priced) return unavailable(priced.problems);
    if (basket.items.reduce((n, l) => n + l.quantity, 0) > MAX_UNITS) return json(200, { state: "unknown", reason: `Clover takes an order of at most ${MAX_UNITS} items here; call the restaurant for a larger one.` });
    const clover = await cloverPrice(conn, basket, priced.subtotal);
    if (!clover) return json(200, { state: "unknown", reason: "Clover prices this basket differently (a discount, a service charge or a change since the menu was read); it cannot be quoted exactly here." });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines,
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: conn.vat, subtotal: priced.subtotal, charges: [], discounts: [], taxes: clover.taxes, total: clover.total },
      fulfilment: { ...basket.fulfilment, ready_at: isoSeconds(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** The order's title in Clover: who it is for, and the offer's mark, by which a lost answer is found again. */
  const titleOf = (name: string, key: string) => `BizPlug ${plain(name, 30)} #${key.slice(0, 12)}`;

  /** An order made by the API is hidden until its state is "open" (Clover's Order schema): make sure it shows. */
  async function shown(conn: Connected, o: Order) {
    if (o.state !== "open") await client(conn).open(o.id);
  }

  /** §7: places a signed quote, once: a repeat answers what the first call answered. */
  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const ready = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const title = titleOf(customer.name, key);
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // An order an earlier attempt made (its answer lost on the way) is found by its title, not made twice.
        const earlier = (await c.ordersTitled(title)).find((o) => !o.deletedTimestamp);
        if (earlier) {
          await shown(conn, earlier);
          return { state: "requested", id: kit.refs.mint(conn, "order", [earlier.id]) };
        }
        // Still on the menu, at the price that was signed: else nothing is made and the customer is asked to quote again.
        const priced = priceBasket(await menuOf(conn, 0), basket);
        if ("problems" in priced) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        const clover = await cloverPrice(conn, basket, priced.subtotal);
        if (!clover || clover.total !== signedTotal) throw new AdapterError("unavailable", "The restaurant's prices changed since the quote; ask for a new one.");
        const at = Number.isNaN(ready) ? now() + conn.leadMinutes * 60_000 : Math.max(ready, now());
        const when = localTime(at, conn.timeZone);
        const note = cap([`Pickup ${when.date} ${when.time}`, customer.name, customer.phone ? `Tel. ${customer.phone}` : "", customer.email, extras.note].filter(Boolean).join(" - "), 500);
        let made: Order;
        try {
          made = await c.createOrder(cartOf(conn, basket, { lineNotes: extras.lineNotes, title, note }));
        } catch (e) {
          // 400 or 422: Clover refused the cart as written, so certainly made nothing.
          if (e instanceof Refused && (e.answered === 400 || e.answered === 422)) throw bad(`Clover refused the order (${e.answered}).`);
          throw e;
        }
        // The signed total is what the customer was told: an order Clover priced otherwise is withdrawn.
        if (made.total !== signedTotal) {
          await c.deleteOrder(made.id);
          throw new AdapterError("unavailable", "The restaurant's prices changed since the quote; ask for a new one.");
        }
        await shown(conn, made);
        return { state: "requested", id: kit.refs.mint(conn, "order", [made.id]) };
      },
    });
    return json(200, answer);
  }

  /** The Clover order an id names, or null when Clover no longer has it. Only an id made for this connection opens. */
  async function orderOfId(conn: Connected, id: string): Promise<Order | null> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    try {
      return await client(conn).order(parts[0]);
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) return null;
      throw e;
    }
  }

  /** Clover's order in order/1's states (README: the mapping). Clover has no "accepted" step on an order. */
  const stateOf = (o: Order | null) => (!o || o.deletedTimestamp ? "cancelled" : o.paymentState === "PAID" ? "completed" : o.paymentState === "REFUNDED" || o.paymentState === "CREDITED" ? "cancelled" : "requested");

  async function orderState(conn: Connected, id: string) {
    const o = await orderOfId(conn, id);
    return json(200, { id, state: stateOf(o), ...(o?.modifiedTime ? { updated_at: isoSeconds(o.modifiedTime) } : {}) });
  }

  /** §7.2: withdraws an order nobody has paid anything on; else 409. */
  async function cancel(conn: Connected, id: string) {
    const o = await orderOfId(conn, id);
    if (stateOf(o) === "cancelled") return json(200, { state: "cancelled" });
    if (o!.paymentState && o!.paymentState !== "OPEN") throw new AdapterError("unavailable", "The restaurant has already taken a payment on this order; call the restaurant to change it.");
    try {
      await client(conn).deleteOrder(o!.id);
    } catch (e) {
      if (!(e instanceof Refused && e.answered === 404)) throw e;
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, { connect, disconnected: (conn) => void cache.delete(conn.id), status, location, menu, quote, order, orderState, cancel });
  return { handle, cfg, kit, contract: "order/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "clover", create: (env, deps) => createAdapter(env, deps) };
