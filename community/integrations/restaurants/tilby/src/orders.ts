/**
 * The order/1 adapter for Tilby (DRAFT contract: ../../kit/contracts/order-1.md).
 *
 *   menu    GET /items (on sale, not deleted), /categories, /departments, mapped by menu.ts
 *   quote   priced here from the connection's price list, VAT included as Tilby's Italian prices are, signed
 *   order   host_confirms: POST /sales, an open take-away sale (`order_type: "take_away"`, `deliver_at`) marked with
 *           `external_id` so a retry finds it; the restaurant sees it in Tilby, prepares it and takes the payment
 *   state   GET /sales/{id}; cancel: DELETE /sales/{id} while the sale is still open
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id. bizplug_checkout is not offered: see README "Not built".
 */
import { randomUUID } from "node:crypto";
import { AdapterError, bad, cap, contractOffers, createKit, createOrderApp, fromMinor, json, placeOnce, readBasket, readCustomer, readMethod, readOrderExtras, unknownOrder, type AdapterModule, type Basket, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { connectShop, type Connection } from "./connection.ts";
import { includedTaxes, mapMenu, priceBasket, publicMenu, type Menu, type PricedLine } from "./menu.ts";
import { TilbyClient, TilbyError, type TilbySale } from "./tilby.ts";
import { hhmm, isOpen, parseHours, type Day } from "./time.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["host_confirms"];
/** The menu is read again after this long; a quote reads it again after QUOTE_FRESH_MS. */
const MENU_TTL_MS = 5 * 60_000;
const QUOTE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
const DEFAULT_LEAD_MINUTES = 20;
const OFFER_MS = 10 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
/** A decimal Tilby takes, from minor units; a net price is Tilby's own two-decimal figure (post_sales: final_net_price). */
const euros = (minor: number, currency: string) => fromMinor(minor, currency);
const net = (minor: number, vat: number) => Math.round(minor / (1 + vat / 100)) / 100;

export function createTilbyOrders(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "tilby", tokenPrefix: "tlb" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; menu: Menu }>();
  const client = (conn: Connected) => new TilbyClient(cfg.tilbyApi, conn.token, kit.fetch);

  /** A Tilby refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => (e instanceof TilbyError ? new AdapterError("upstream_unavailable", `Tilby refused the request (${e.status}).`) : e);

  async function menuOf(conn: Connected, maxAge = MENU_TTL_MS): Promise<Menu> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.menu;
    const c = client(conn);
    let menu: Menu;
    try {
      const [items, categories, departments] = await Promise.all([c.items(), c.categories(), c.departments()]);
      menu = mapMenu(items, categories, departments, conn.priceList, cfg.currency);
    } catch (e) {
      throw upstream(e);
    }
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), menu });
    return menu;
  }

  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function status(conn: Connected) {
    const session = await client(conn).session().catch((e) => Promise.reject(upstream(e)));
    const menu = await menuOf(conn, 0);
    return json(200, { ok: true, label: cap(`Tilby: ${session.shop.name ?? conn.shopName} (${menu.items.length} items)`, 120), items: menu.items.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const hours = hoursOf(conn);
    const days: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    return json(200, {
      id: String(conn.shopId),
      name: conn.shopName,
      currency: cfg.currency,
      timezone: conn.timeZone,
      ...(hours ? { hours: days.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  async function menu(conn: Connected) {
    return json(200, publicMenu(await menuOf(conn)));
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

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const priced = priceBasket(await menuOf(conn, QUOTE_FRESH_MS), basket);
    if (!priced.ok) return json(200, { state: "unavailable", problems: priced.problems });
    const taxes = includedTaxes(priced.lines);
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ menuItem: _m, chosen: _c, ...l }) => l),
      price: { currency: cfg.currency, minor_unit: true, exact: true, tax_included: true, subtotal: priced.subtotal, charges: [], discounts: [], taxes, total: priced.subtotal },
      fulfilment: { ...basket.fulfilment, ready_at: iso(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** The sale Tilby is sent for a priced basket: an open take-away sale, VAT-inclusive prices as decimals. */
  function saleOf(conn: Connected, lines: PricedLine[], notes: string[], extras: { note: string; customer: { name: string; email: string; phone?: string }; externalId: string; deliverAt: number; total: number }) {
    const seller = { seller_id: conn.sellerId, seller_name: conn.sellerName };
    const [first, ...rest] = extras.customer.name.split(" ");
    const saleItems = lines.map((l, i) => {
      const s = l.menuItem.sale;
      const vat = s.vatPerc as number;
      return {
        uuid: randomUUID(),
        type: "sale",
        item_id: s.itemId,
        name: l.name,
        ...(s.sku ? { sku: s.sku } : {}),
        ...(s.categoryId !== undefined ? { category_id: s.categoryId, category_name: s.categoryName } : {}),
        department_id: s.department!.id,
        department_name: s.department!.name,
        department: { id: s.department!.id, name: s.department!.name, vat_id: s.department!.vat_id, ...(s.department!.vat ? { vat: s.department!.vat } : {}) },
        vat_perc: vat,
        price: euros(l.menuItem.price as number, cfg.currency),
        quantity: l.quantity,
        final_price: euros(l.unit_price, cfg.currency),
        final_net_price: net(l.unit_price, vat),
        price_changes: [],
        variations: l.chosen.map((o) => ({ variation_id: o.variationId, variation_value_id: o.valueId, name: l.menuItem.option_groups.find((g) => g.options.includes(o))?.name, value: o.name, price_difference: euros(o.price as number, cfg.currency) })),
        ...(notes[i] ? { notes: notes[i] } : {}),
        ...seller,
      };
    });
    const amount = euros(extras.total, cfg.currency);
    return {
      uuid: randomUUID(),
      name: cap(`BizPlug asporto - ${extras.customer.name}`, 60),
      currency: cfg.currency,
      open_at: iso(now()),
      status: "open",
      order_type: "take_away",
      deliver_at: iso(extras.deliverAt),
      external_id: extras.externalId,
      channel: "bizplug",
      notes: cap([extras.note, extras.customer.phone ? `Tel. ${extras.customer.phone}` : "", extras.customer.email].filter(Boolean).join(" - "), 500),
      sale_customer: { uuid: randomUUID(), first_name: first, last_name: rest.join(" ") || first, email: extras.customer.email, ...(extras.customer.phone ? { mobile: extras.customer.phone } : {}) },
      amount,
      final_amount: amount,
      final_net_amount: Math.round(saleItems.reduce((s, x) => s + x.final_net_price * 100 * x.quantity, 0)) / 100,
      price_changes: [],
      sale_items: saleItems,
      ...seller,
    };
  }

  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket: Basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const signedReady = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const externalId = `bizplug-${key}`;
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A sale an earlier attempt made (its answer lost on the way) is found by its mark, not made twice.
        const earlier = (await c.salesByExternalId(externalId).catch((e) => Promise.reject(upstream(e)))).find((s) => !s.deleted_at);
        if (earlier) return { state: "requested", id: kit.refs.mint(conn, "order", [earlier.id]) };
        // Still on sale, at the price that was signed: else nothing is sent and the customer is asked to quote again.
        const priced = priceBasket(await menuOf(conn, 0), basket);
        if (!priced.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        if (priced.subtotal !== signedTotal) throw new AdapterError("unavailable", "The restaurant's prices changed since the quote; ask for a new one.");
        const deliverAt = Number.isNaN(signedReady) ? now() + conn.leadMinutes * 60_000 : Math.max(signedReady, now());
        let sale: TilbySale;
        try {
          sale = await c.createSale(saleOf(conn, priced.lines, extras.lineNotes, { note: extras.note, customer, externalId, deliverAt, total: signedTotal }));
        } catch (e) {
          // 422: Tilby refused the sale as written, so certainly made nothing.
          if (e instanceof TilbyError && e.status === 422) throw bad("Tilby refused the order (422).");
          throw upstream(e);
        }
        if (!sale || typeof sale.id !== "number") throw new AdapterError("upstream_unavailable", "Tilby's answer to the order had no sale id.");
        return { state: "requested", id: kit.refs.mint(conn, "order", [sale.id]) };
      },
    });
    return json(200, answer);
  }

  async function saleOfId(conn: Connected, id: string): Promise<TilbySale> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    try {
      return await client(conn).sale(Number(parts[0]));
    } catch (e) {
      if (e instanceof TilbyError && e.status === 404) return { id: Number(parts[0]), deleted_at: "gone" };
      throw upstream(e);
    }
  }

  /** Tilby's sale, in order/1's states: deleted is cancelled, closed (paid at the till) is completed, open is requested. */
  const stateOf = (s: TilbySale) => (s.deleted_at ? "cancelled" : s.status === "closed" ? "completed" : s.status === "stored" ? "accepted" : "requested");

  async function orderState(conn: Connected, id: string) {
    const sale = await saleOfId(conn, id);
    const updated = sale.updated_at ?? sale.lastupdate_at;
    return json(200, { id, state: stateOf(sale), ...(updated && !Number.isNaN(Date.parse(updated)) ? { updated_at: iso(Date.parse(updated)) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const sale = await saleOfId(conn, id);
    const state = stateOf(sale);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The restaurant has already taken this order; call the restaurant to change it.");
    try {
      await client(conn).deleteSale(sale.id);
    } catch (e) {
      if (!(e instanceof TilbyError && e.status === 404)) throw upstream(e);
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, {
    async connect(body) {
      const shop = await connectShop(body, cfg.tilbyApi, kit.fetch, { leadMinutes: DEFAULT_LEAD_MINUTES });
      const conn = { id: kit.tokens.newId(), ...shop };
      const m = await menuOf(conn, 0);
      if (!m.items.length) throw bad("This Tilby shop has no item on sale to offer.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Tilby: ${shop.shopName} (${m.items.length} items, price list ${shop.priceList})`, 120) });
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
export const tilby: AdapterModule = { id: "tilby", create: (env, deps) => createTilbyOrders(env, deps) };
