/**
 * The order/1 adapter for Foodics (DRAFT contract: ../../kit/contracts/order-1.md), for restaurants, cafés and
 * kitchens on the Foodics POS (Saudi Arabia, the Gulf, Egypt and the wider region).
 *
 *   menu    GET /settings and GET /products (active, with category, branch prices and stock, modifiers and their
 *           options), for the connection's branch, mapped by menu.ts; kept 5 minutes (Foodics allows 90 calls a minute)
 *   quote   the basket priced here from the menu (read again if older than a minute), then by Foodics itself
 *           (POST /orders_calculator, which sends no order): its total, with its tax and rounding, is what the offer signs
 *   order   host_confirms: POST /orders, a pick-up order (type 2) in the branch, with an order id made here from the
 *           offer (UUIDv4), so a retry is refused by Foodics as "Duplicate ID" and found again, never made twice. It
 *           reaches the cashier as a pending order the branch accepts or declines, and is paid at the branch
 *   state   GET /orders/{id}; cancel: PUT /orders/{id} with status 3 (declined) while it is still pending
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id. Only "this order was withdrawn through BizPlug" is kept, so its state says cancelled, not declined.
 */
import { createHash, randomUUID } from "node:crypto";
import { AdapterError, bad, cap, contractOffers, createKit, createOrderApp, fromMinor, hhmm, isOpen, json, local, minorDigits, parseHours, placeOnce, readBasket, readCustomer, readMethod, readOrderExtras, toMinor, unknownOrder, type AdapterModule, type Basket, type Conn, type Day, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { connectBusiness, readFields, type Connection } from "./connection.ts";
import { FoodicsClient, FoodicsError, PRODUCT_INCLUDE, type FCalculated, type FOrder, type FProduct, type FSettings } from "./foodics.ts";
import { mapMenu, priceBasket, publicMenu, type Menu, type PricedLine } from "./menu.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };
type Loaded = Menu & { rounding: { method?: string; level?: number } };

const METHODS = ["host_confirms"];
const MENU_TTL_MS = 5 * 60_000;
const QUOTE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
/** Pages of 50 products: 500 items, the contract's most. */
const MENU_PAGES = 10;
const OFFER_MS = 10 * 60_000;
/** An order withdrawn through BizPlug is remembered this long, so its state says cancelled. */
const WITHDRAWN_MS = 90 * 86_400_000;
const PICKUP = 2;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Foodics' own date-time form, in UTC (apidocs: API Timing): "2027-03-12 18:30:00". */
const foodicsTime = (ms: number) => iso(ms).replace("T", " ").replace("Z", "");
const fromFoodicsTime = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? Date.parse(`${v.replace(" ", "T")}Z`) : NaN);

/** A UUIDv4 for the order, made from the offer: the same offer always gives the same order id. */
export function orderUuid(connId: string, key: string): string {
  const h = createHash("sha256").update(`bizplug-foodics-order\u0000${connId}\u0000${key}`).digest();
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Calling codes, longest first, to split a phone as Foodics takes it (customer_dial_code, customer_phone). */
const DIAL = ["966", "974", "971", "965", "973", "968", "962", "961", "964", "963", "967", "970", "972", "212", "213", "216", "218", "249", "20", "30", "31", "32", "33", "34", "39", "41", "44", "49", "90", "91", "92", "1"];
export function splitPhone(phone: string | undefined): { dial: number; number: string } | null {
  if (!phone) return null;
  const t = phone.trim().replace(/^00/, "+");
  if (!t.startsWith("+")) return null;
  const digits = t.slice(1).replace(/[\s().-]/g, "");
  if (!/^\d{6,15}$/.test(digits)) return null;
  const code = DIAL.find((d) => digits.startsWith(d));
  return code && digits.length - code.length >= 5 ? { dial: Number(code), number: digits.slice(code.length) } : null;
}

export function createFoodicsOrders(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; menu: Loaded }>();
  const client = (conn: Connected) => new FoodicsClient(cfg.api, conn.token, kit.fetch);
  /** A Foodics refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => (e instanceof FoodicsError ? new AdapterError("upstream_unavailable", `Foodics refused the request (${e.status}: ${e.message}).`) : e);

  async function menuOf(conn: Connected, maxAge = MENU_TTL_MS): Promise<Loaded> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.menu;
    const c = client(conn);
    let settings: FSettings;
    let products: { rows: FProduct[]; more: boolean };
    try {
      settings = await c.settings();
      products = await c.list<FProduct>("/products", { include: PRODUCT_INCLUDE, "filter[is_active]": "true", ...(conn.menuGroupId ? { "filter[groups.id]": conn.menuGroupId } : {}) }, MENU_PAGES);
    } catch (e) {
      throw upstream(e);
    }
    // The currency is the one connected: a business that changed it is asked to connect again, never quoted in another.
    if (settings.business_currency !== undefined && settings.business_currency !== conn.currency) throw new AdapterError("unauthorized", "The business's currency in Foodics changed; connect again.");
    const menu: Loaded = { ...mapMenu(products.rows, conn.branchId, conn.currency, settings.tax_inclusive_pricing === true, products.more), rounding: { method: settings.final_price_rounding_method, level: settings.final_price_rounding_level } };
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), menu });
    return menu;
  }

  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function status(conn: Connected) {
    const who = await client(conn).whoami().catch((e) => Promise.reject(upstream(e)));
    const m = await menuOf(conn);
    return json(200, { ok: true, label: cap(`Foodics: ${who.business?.name ?? conn.businessName}, ${conn.branchName} (${m.items.length} items)`, 120), items: m.items.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const hours = hoursOf(conn);
    const days: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const address = { ...(conn.address ? { line1: conn.address } : {}), ...(conn.country ? { country: conn.country } : {}) };
    return json(200, {
      id: conn.branchId,
      name: cap(`${conn.businessName} - ${conn.branchName}`, 120),
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(conn.address ? { address } : {}),
      ...(conn.phone ? { phone: conn.phone } : {}),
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
    if (category && !/^[A-Za-z0-9._:-]{1,64}$/.test(category)) throw bad("category must be a category id from /v1/menu.");
    return json(200, publicMenu(await menuOf(conn), { ...(q ? { q } : {}), ...(category ? { category } : {}) }));
  }

  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    if (hours && !isOpen(hours, at, conn.timeZone)) return { reason: "closed" };
    return { at };
  }

  const major = (minor: number, currency: string) => fromMinor(minor, currency);

  /** The products of a Foodics order (and of a calculation): our unit prices, each option once per unit of the line. */
  const productsOf = (conn: Connected, lines: PricedLine[], notes: string[] = []) =>
    lines.map((l, i) => ({
      product_id: l.item,
      quantity: l.quantity,
      unit_price: major(l.basePrice, conn.currency),
      ...(l.options.length ? { options: l.options.map((o) => ({ modifier_option_id: o.id, quantity: l.quantity, unit_price: major(o.price, conn.currency) })) } : {}),
      ...(notes[i] ? { kitchen_notes: notes[i] } : {}),
    }));

  /**
   * Foodics' calculation as the offer's price, or why it cannot be signed. The total must be an exact amount; each
   * line's total must be ours (the unit prices sent); the difference between the total and the lines is Foodics' tax
   * (added, when prices exclude tax) and its total-price rounding (settings: final_price_rounding_*), never more than
   * one rounding step.
   */
  function priceOf(conn: Connected, m: Loaded, calc: FCalculated | null, lines: PricedLine[], subtotal: number): { price: Record<string, unknown>; rates: (number | undefined)[] } | { reason: string } {
    const cur = conn.currency;
    if (!calc || !Array.isArray(calc.products) || calc.products.length !== lines.length) return { reason: "Foodics did not calculate the order." };
    const total = toMinor(calc.total_price, cur);
    if (total === null) return { reason: "Foodics' total could not be read exactly." };
    if ((calc.discount_amount ?? 0) !== 0 || (Array.isArray(calc.charges) && calc.charges.length) || (Array.isArray(calc.combos) && calc.combos.length)) return { reason: "Foodics added a discount or a charge the quote cannot state." };
    const scale = 10 ** minorDigits(cur);
    const byRate = new Map<number, number>();
    const rates: (number | undefined)[] = [];
    for (const [i, p] of calc.products.entries()) {
      if (p.product_id !== lines[i].item || toMinor(p.total_price, cur) !== lines[i].total) return { reason: "Foodics priced a line differently from the menu; ask again shortly." };
      const taxes = [...(p.taxes ?? []), ...(p.options ?? []).flatMap((o) => o.taxes ?? [])];
      for (const t of taxes) {
        if (typeof t.rate !== "number" || typeof t.amount !== "number" || !Number.isFinite(t.amount)) return { reason: "Foodics' tax could not be read." };
        byRate.set(t.rate, (byRate.get(t.rate) ?? 0) + t.amount);
      }
      const own = [...new Set((p.taxes ?? []).map((t) => t.rate))];
      rates.push(own.length === 1 ? own[0] : undefined);
    }
    const taxSum = [...byRate.values()].reduce((s, a) => s + a, 0) * scale;
    const added = m.taxIncluded ? 0 : Math.round(taxSum);
    const rounding = total - subtotal - added;
    const step = Math.round((typeof m.rounding.level === "number" && m.rounding.level > 0 && m.rounding.level <= 1 ? m.rounding.level : 1) * scale);
    if (Math.abs(rounding) > step || (m.rounding.method === "none" && rounding !== 0)) return { reason: "Foodics' total does not add up from its lines and tax." };
    const taxes = [...byRate].sort((a, b) => a[0] - b[0]).map(([rate, amount]) => ({ label: `Tax ${rate}%`, rate, amount: Math.round(amount * scale), included: m.taxIncluded }));
    // An added tax is part of the signed total: shown per rate when the rates add up to it, else as one amount.
    const shown = m.taxIncluded || taxes.reduce((s, t) => s + t.amount, 0) === added ? taxes : [{ label: "Tax", amount: added, included: false }];
    return {
      rates,
      price: {
        currency: cur,
        minor_unit: true,
        exact: true,
        tax_included: m.taxIncluded,
        subtotal,
        charges: rounding > 0 ? [{ label: "Rounding", amount: rounding }] : [],
        discounts: rounding < 0 ? [{ label: "Rounding", amount: -rounding }] : [],
        taxes: shown.filter((t) => t.amount !== 0),
        total,
      },
    };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const m = await menuOf(conn, QUOTE_FRESH_MS);
    const priced = priceBasket(m, basket);
    if (!priced.ok) return json(200, { state: "unavailable", problems: priced.problems });
    let calc: FCalculated;
    try {
      calc = await client(conn).calculate({ id: randomUUID(), type: PICKUP, branch_id: conn.branchId, products: productsOf(conn, priced.lines) });
    } catch (e) {
      if (e instanceof FoodicsError) return json(200, { state: "unknown", reason: cap(`Foodics did not calculate the order (${e.message}).`, 200) });
      throw e;
    }
    const p = priceOf(conn, m, calc, priced.lines, priced.subtotal);
    if ("reason" in p) return json(200, { state: "unknown", reason: p.reason });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ basePrice: _b, ...l }, i) => ({ ...l, ...(p.rates[i] !== undefined ? { tax_rate: p.rates[i] } : {}) })),
      price: p.price,
      fulfilment: { ...basket.fulfilment, ready_at: iso(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  const totalOf = (conn: Connected, o: FOrder | null) => (o ? toMinor(o.total_price, conn.currency) : null);

  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket: Basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const signedLines = offer.lines as { unit_price: number }[];
    const signedReady = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const id = orderUuid(conn.id, key);
    const c = client(conn);
    const answerFor = async (o: FOrder | null): Promise<Record<string, unknown>> => {
      if (!o) throw new AdapterError("upstream_unavailable", "Foodics' answer to the order had no order.");
      if (o.status !== 3 && totalOf(conn, o) === signedTotal) return { state: "requested", id: kit.refs.mint(conn, "order", [id]) };
      // Made at another total (a tax or rounding changed since the quote): declined at once, never answered as this order.
      if (o.status === 1) await c.decline(id).catch((e) => Promise.reject(e instanceof FoodicsError ? new AdapterError("upstream_unavailable", "Foodics did not take back an order at another total; try again shortly.") : e));
      if (o.status !== 1 && o.status !== 3) throw new AdapterError("upstream_unavailable", "Foodics has this order at another total; call the restaurant.");
      throw new AdapterError("unavailable", "The restaurant's prices or taxes changed since the quote; ask for a new one.");
    };
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // Still on the menu at the prices signed: else nothing is sent and the customer is asked to quote again.
        const priced = priceBasket(await menuOf(conn, QUOTE_FRESH_MS), basket);
        if (!priced.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        if (priced.lines.some((l, i) => l.unit_price !== signedLines[i]?.unit_price)) throw new AdapterError("unavailable", "The restaurant's prices changed since the quote; ask for a new one.");
        const scheduled = basket.fulfilment.when !== "asap";
        const ready = Number.isNaN(signedReady) ? now() + conn.leadMinutes * 60_000 : Math.max(signedReady, now());
        const at = local(ready, conn.timeZone);
        const phone = splitPhone(customer.phone);
        const input = {
          id,
          type: PICKUP,
          branch_id: conn.branchId,
          products: productsOf(conn, priced.lines, extras.lineNotes),
          ...(scheduled ? { due_at: foodicsTime(ready) } : {}),
          customer_notes: cap([`BizPlug pickup ${at.date} ${hhmm(at.minutes)}: ${customer.name}`, customer.phone ? `Tel. ${customer.phone}` : "", customer.email, extras.note].filter(Boolean).join(" - "), 500),
          ...(phone ? { customer_name: cap(customer.name, 60), customer_dial_code: phone.dial, customer_phone: phone.number } : {}),
          meta: { external_number: `BP-${key.slice(0, 8)}`, bizplug_offer: key },
        };
        let made: FOrder | null;
        try {
          made = await c.createOrder(input);
        } catch (e) {
          if (e instanceof FoodicsError && e.status === 422) {
            // This offer's order id was used: an earlier attempt made it (its answer lost on the way). Found, not made twice.
            if ((e.errors.id ?? []).some((m) => /duplicate/i.test(String(m)))) return answerFor(await c.order(id).catch((x) => Promise.reject(x instanceof FoodicsError ? new AdapterError("upstream_unavailable", "Foodics did not show an order it says exists; try again shortly.") : x)));
            throw bad(`Foodics refused the order (${cap(Object.values(e.errors).flat()[0] ?? e.message, 160)}).`);
          }
          if (e instanceof FoodicsError) throw new AdapterError("upstream_unavailable", `Foodics refused the order (${e.status}).`);
          throw e;
        }
        return answerFor(made);
      },
    });
    return json(200, answer);
  }

  const withdrawnKey = (foodicsId: string) => `withdrawn:${foodicsId}`;

  async function orderOf(conn: Connected, ref: string): Promise<{ foodicsId: string; order: FOrder | null }> {
    const parts = kit.refs.open(conn, "order", ref);
    if (!parts) throw unknownOrder();
    const foodicsId = String(parts[0]);
    try {
      return { foodicsId, order: await client(conn).order(foodicsId) };
    } catch (e) {
      if (e instanceof FoodicsError && e.status === 404) return { foodicsId, order: null };
      throw upstream(e);
    }
  }

  /**
   * Foodics' order status in order/1's states: 1 pending and 8 draft are requested; 2 active and 6 joined accepted;
   * 4 closed completed; 3 declined (cancelled when it was withdrawn through BizPlug); 5 returned and 7 void cancelled.
   */
  async function stateOf(foodicsId: string, o: FOrder | null): Promise<string> {
    if (!o) return "cancelled";
    switch (o.status) {
      case 1:
      case 8:
        return "requested";
      case 2:
      case 6:
        return "accepted";
      case 4:
        return "completed";
      case 3:
        return (await kit.store.get(withdrawnKey(foodicsId))) !== null ? "cancelled" : "declined";
      default:
        return "cancelled";
    }
  }

  async function orderState(conn: Connected, ref: string) {
    const { foodicsId, order: o } = await orderOf(conn, ref);
    const updated = fromFoodicsTime(o?.updated_at);
    return json(200, { id: ref, state: await stateOf(foodicsId, o), ...(Number.isNaN(updated) ? {} : { updated_at: iso(updated) }) });
  }

  async function cancel(conn: Connected, ref: string) {
    const { foodicsId, order: o } = await orderOf(conn, ref);
    const state = await stateOf(foodicsId, o);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The restaurant has already taken this order; call the restaurant to change it.");
    try {
      await client(conn).decline(foodicsId);
    } catch (e) {
      if (e instanceof FoodicsError && e.status === 422) throw new AdapterError("unavailable", "The restaurant has already taken this order; call the restaurant to change it.");
      throw upstream(e);
    }
    await kit.store.set(withdrawnKey(foodicsId), "1", WITHDRAWN_MS).catch(() => undefined);
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, {
    async connect(body) {
      const fields = readFields(body);
      const business = await connectBusiness(fields, cfg.api, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), token: fields.token, ...business };
      const m = await menuOf(conn, 0);
      if (!m.items.length) throw bad("This Foodics branch has no active product to offer.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Foodics: ${business.businessName}, ${business.branchName} (${m.items.length} items, ${conn.currency})`, 120) });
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
export const foodics: AdapterModule = { id: "foodics", create: (env, deps) => createFoodicsOrders(env, deps) };
