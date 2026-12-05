/**
 * The order/1 adapter for Loyverse (DRAFT contract: the kit's contracts/order-1.md).
 *
 *   menu    GET /items, /categories, /modifiers, /taxes, mapped for the connection's store by menu.ts
 *   quote   priced here from the store's variant prices (INCLUDED taxes are in them), signed
 *   order   bizplug_checkout only. Loyverse's API writes one kind of sale, a paid sales receipt (POST /receipts:
 *           "Create a sales receipt", with its payment); it has no open ticket or unpaid order a restaurant could
 *           accept first. So an order is held here (nothing is written to Loyverse), BizPlug's checkout charges the
 *           signed total, and only then does POST /v1/order/{id}/confirm record the paid receipt in Loyverse, with
 *           the business's own payment type for BizPlug. host_confirms is not offered: README "Why not host_confirms".
 *   state   held / released from the hold; confirmed or cancelled from the receipt (GET /receipts/{number})
 *
 * What a held order needs again at confirmation (its lines, the customer's name and contact, the note) is kept sealed
 * in the store (`kit.secrets`) until the hold ends plus an hour; nothing else is kept.
 */
import {
  AdapterError,
  bad,
  cap,
  contractOffers,
  createKit,
  createOrderApp,
  fromMinor,
  getJson,
  hhmm,
  isOpen,
  isoSeconds,
  json,
  local,
  minorDigits,
  parseHours,
  placeOnce,
  plain,
  priceable,
  readBasket,
  readCustomer,
  readMethod,
  readOrderExtras,
  setJson,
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
import { loadConfig } from "./config.ts";
import { includedTaxes, mapMenu, priceBasket, publicMenu, type Menu, type PricedLine } from "./menu.ts";
import { LoyverseClient, Refused, type NewReceipt, type Receipt, type Store } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  /** The personal access token (Back Office, Integrations, Access tokens). */
  token: string;
  storeId: string;
  storeName: string;
  currency: string;
  /** The payment type a paid BizPlug order is recorded with (one the business made, named in `payment_type`). */
  paymentTypeId: string;
  /** The restaurant's IANA time zone: Loyverse's API names none for a store. */
  timeZone: string;
  /** Pickup hours as typed (`mon-fri 12:00-15:00`), when given. */
  hours?: string;
  leadMinutes: number;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["bizplug_checkout"];
const OFFER_MS = 10 * 60_000;
/** BizPlug's checkout page stays open about 31 minutes, and a hold that ends in under 35 is refused. */
const HOLD_MINUTES = 45;
const DEFAULT_LEAD_MINUTES = 20;
const DEFAULT_PAYMENT_TYPE = "BizPlug";
const MENU_TTL_MS = 5 * 60_000;
const QUOTE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
/** How long a receipt number is remembered for an order's state (it is also found by its order name). */
const RECEIPT_KEPT_MS = 60 * 24 * 3600_000;
const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** A held order, as kept (sealed) until it is paid: what the receipt needs. */
type Held = {
  lines: { variantId: string; quantity: number; price: number; taxIds: string[]; options: { id: string; price: number }[]; note?: string }[];
  customer: { name: string; email: string; phone?: string };
  note: string;
  readyAt: number;
};

/** The order name a receipt carries (PostReceipt.order): how a receipt an earlier attempt made is found again. */
const orderName = (key: string) => `BizPlug-${key}`;

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; menu: Menu }>();
  const client = (conn: { token: string }) => new LoyverseClient({ api: cfg.api, fetch: kit.fetch }, conn.token);
  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function menuOf(conn: Pick<Connected, "id" | "token" | "storeId" | "currency">, maxAge = MENU_TTL_MS): Promise<Menu> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.menu;
    const c = client(conn);
    const [items, categories, modifiers, taxes] = await Promise.all([c.items(), c.categories(), c.modifiers(), c.taxes()]);
    const menu = mapMenu({ items, categories, modifiers, taxes }, conn.storeId, conn.currency);
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), menu });
    return menu;
  }

  /** order/1 §2 (stay/1 §10 `fields`): the access token, checked with Loyverse, the store and payment type it names. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const token = text("access_token");
    // Printable characters only: the token goes into a request header.
    if (!token || token.length > 512 || /[^\x21-\x7e]/.test(token)) throw bad("A Loyverse access token is required.");
    const timeZone = text("time_zone");
    if (!timeZone || !validZone(timeZone)) throw bad("time_zone must be your restaurant's time zone, such as Europe/Lisbon.");
    const hours = text("pickup_hours");
    if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 12:00-15:00 19:00-23:00; sat 12:00-23:00");
    const lead = text("lead_minutes") ? Number(text("lead_minutes")) : DEFAULT_LEAD_MINUTES;
    if (!Number.isInteger(lead) || lead < 0 || lead > 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 1440.");
    const paymentTypeName = text("payment_type") || DEFAULT_PAYMENT_TYPE;
    const askedStore = text("store_id");

    const c = client({ token });
    const merchant = await c.merchant().catch((e) => Promise.reject(e instanceof AdapterError && e.code === "unauthorized" ? bad("Loyverse refused this access token.") : e));
    const currency = String(merchant.currency?.code ?? "");
    if (!priceable(currency)) throw bad(`This account's prices are in ${plain(currency, 10) || "no currency"}, which cannot be passed on exactly.`);
    if (typeof merchant.currency?.decimal_places === "number" && merchant.currency.decimal_places !== minorDigits(currency)) throw bad(`Loyverse keeps ${currency} with ${merchant.currency.decimal_places} decimals, not the currency's ${minorDigits(currency)}: prices cannot be passed on exactly.`);
    const stores = (await c.stores()).filter((s) => !s.deleted_at);
    let store: Store | undefined;
    if (askedStore) store = stores.find((s) => s.id === askedStore);
    else if (stores.length === 1) store = stores[0];
    if (!store) {
      const list = stores.map((s) => `${plain(s.name, 40)} (${s.id})`).join(", ");
      throw bad(askedStore ? `No store ${plain(askedStore, 64)} in this account. Stores: ${list}` : `This account has ${stores.length} stores: give store_id, one of ${list}`);
    }
    const storeId = store.id;
    const paymentType = (await c.paymentTypes()).find((p) => !p.deleted_at && plain(p.name, 60).toLowerCase() === paymentTypeName.toLowerCase() && (!Array.isArray(p.stores) || p.stores.includes(storeId)));
    if (!paymentType) throw bad(`Make a payment type named "${plain(paymentTypeName, 40)}" (type Other) for this store in Loyverse's Back Office (Settings, Payment types), then connect again: paid BizPlug orders are recorded with it.`);
    const conn: Connected = { id: kit.tokens.newId(), token, storeId, storeName: plain(store.name, 80) || plain(merchant.business_name, 80) || "Loyverse", currency, paymentTypeId: paymentType.id, timeZone, ...(hours ? { hours } : {}), leadMinutes: lead };
    const menu = await menuOf(conn, 0);
    if (!menu.items.length) throw bad("This Loyverse store has no item to offer.");
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Loyverse: ${conn.storeName} (${menu.items.length} items)`, 120) });
  }

  /** §1: the Test button. It asks Loyverse, so a token that was deleted shows here (401). */
  async function status(conn: Connected) {
    const merchant = await client(conn).merchant();
    const menu = await menuOf(conn, 0);
    return json(200, { ok: true, label: cap(`Loyverse: ${conn.storeName || plain(merchant.business_name, 80)} (${menu.items.length} items)`, 120), items: menu.items.length, billing: { state: "free" } });
  }

  /** §4: the store, its address and phone as Loyverse has them, the zone and pickup hours the business typed. */
  async function location(conn: Connected) {
    const store = (await client(conn).stores()).find((s) => s.id === conn.storeId);
    if (!store || store.deleted_at) throw new AdapterError("upstream_unavailable", "The connected store is no longer in this Loyverse account; connect again.");
    const address = Object.fromEntries(
      [
        ["line1", plain(store.address, 120)],
        ["city", plain(store.city, 120)],
        ["postal_code", plain(store.postal_code, 20)],
        ["country", /^[A-Z]{2}$/.test(String(store.country ?? "").toUpperCase()) ? String(store.country).toUpperCase() : ""],
      ].filter(([, v]) => v),
    );
    const hours = hoursOf(conn);
    return json(200, {
      id: conn.storeId,
      name: plain(store.name, 120) || conn.storeName,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(Object.keys(address).length ? { address } : {}),
      ...(plain(store.phone_number, 40) ? { phone: plain(store.phone_number, 40) } : {}),
      ...(hours ? { hours: DAYS.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  /** §5: the store's menu, narrowed here by `q` and `category` (Loyverse's API has no search). */
  async function menu(conn: Connected, url: URL) {
    const q = (url.searchParams.get("q") ?? "").trim();
    const category = (url.searchParams.get("category") ?? "").trim();
    if (q.length > 100) throw bad("q is longer than 100 characters.");
    return json(200, publicMenu(await menuOf(conn), { ...(q ? { q } : {}), ...(category ? { category } : {}) }));
  }

  /** When the order can be picked up (ms), or why not: before the lead time, or outside the pickup hours. */
  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    return hours && !isOpen(hours, at, conn.timeZone) ? { reason: "closed" } : { at };
  }

  /** §6: the binding price of one basket, signed. */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const priced = priceBasket(await menuOf(conn, QUOTE_FRESH_MS), basket);
    if (!priced.ok) return json(200, { state: "unavailable", problems: priced.problems });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ receipt: _r, ...l }) => l),
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: true, subtotal: priced.subtotal, charges: [], discounts: [], taxes: includedTaxes(priced.lines), total: priced.subtotal },
      fulfilment: { ...basket.fulfilment, ready_at: isoSeconds(time.at) },
      ordering: { methods: METHODS, payment: "bizplug_checkout" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** §7, bizplug_checkout: a hold of 45 minutes, kept here; nothing reaches Loyverse before the payment. */
  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket: Basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const price = offer.price as { total: number; currency: string };
    const ready = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // Still on sale, at the price that was signed: else nothing is held and the customer is asked to quote again.
        const priced = priceBasket(await menuOf(conn, 0), basket);
        if (!priced.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        if (priced.subtotal !== price.total) throw new AdapterError("unavailable", "The restaurant's prices changed since the quote; ask for a new one.");
        const holdUntil = Math.floor((now() + HOLD_MINUTES * 60_000) / 1000);
        const held: Held = {
          lines: priced.lines.map((l: PricedLine, i) => ({ variantId: l.receipt.variantId, quantity: l.quantity, price: l.receipt.price, taxIds: l.receipt.taxIds, options: l.options.map((o) => ({ id: o.id, price: o.price })), ...(extras.lineNotes[i] ? { note: extras.lineNotes[i] } : {}) })),
          customer,
          note: extras.note,
          readyAt: Number.isNaN(ready) ? now() + conn.leadMinutes * 60_000 : ready,
        };
        await kit.secrets.set(`hold:${key}`, JSON.stringify(held), (HOLD_MINUTES + 60) * 60_000);
        const id = kit.refs.mint(conn, "hold", [key, price.total, price.currency, holdUntil]);
        return { state: "held", id, hold_until: isoSeconds(holdUntil * 1000) };
      },
    });
    return json(200, answer);
  }

  /** What an order id names. Only an id this adapter made for this connection opens. */
  function orderOf(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "hold", id);
    if (!parts) throw unknownOrder();
    return { key: String(parts[0]), total: Number(parts[1]), currency: String(parts[2]), holdUntil: Number(parts[3]) * 1000 };
  }

  /** The receipt an order became, if it was paid: remembered here, else found in Loyverse by its order name. */
  async function receiptOf(conn: Connected, key: string): Promise<Receipt | null> {
    const number = await getJson<string>(kit.store, `receipt:${key}`);
    const c = client(conn);
    if (number) return (await c.receipt(number)) ?? { receipt_number: number, cancelled_at: "gone" };
    return (await c.receiptsByOrder(orderName(key), conn.storeId)).find((r) => r.order === orderName(key) && r.receipt_type !== "REFUND") ?? null;
  }

  /** §7.1: confirmed (or cancelled in Loyverse) once paid; else held until the hold ends or is released. */
  async function orderState(conn: Connected, id: string) {
    const o = orderOf(conn, id);
    const r = await receiptOf(conn, o.key);
    if (r) {
      const updated = Date.parse(String(r.updated_at ?? ""));
      return json(200, { id, state: r.cancelled_at ? "cancelled" : "confirmed", ...(Number.isNaN(updated) ? {} : { updated_at: isoSeconds(updated) }) });
    }
    const released = (await kit.store.get(`released:${o.key}`)) !== null || now() >= o.holdUntil;
    return json(200, { id, state: released ? "released" : "held" });
  }

  /** §7: BizPlug charged the signed total. Records the paid sales receipt in Loyverse, once, however often it is called. */
  async function confirm(conn: Connected, id: string, body: Record<string, unknown>) {
    const o = orderOf(conn, id);
    const p = body.payment && typeof body.payment === "object" ? (body.payment as Record<string, unknown>) : {};
    if (p.amount !== o.total || p.currency !== o.currency) throw bad("The payment is not the amount that was quoted.");
    const reference = plain(p.reference, 200);
    if (!reference) throw bad("payment.reference is required.");
    const provider = plain(p.provider, 60);
    const answer = await placeOnce(kit.store, {
      key: `paid:${o.key}`,
      method: "confirm",
      expired: false,
      name: cfg.name,
      work: async () => {
        // A receipt an earlier attempt made (its answer lost on the way) is found by its order name, not made twice.
        const earlier = await receiptOf(conn, o.key);
        if (earlier) return { state: "confirmed", order_reference: earlier.receipt_number };
        if ((await kit.store.get(`released:${o.key}`)) !== null || now() >= o.holdUntil) throw new AdapterError("unavailable", "The hold was over before the payment; the order was not recorded in Loyverse.");
        const kept = await kit.secrets.get(`hold:${o.key}`);
        if (!kept) throw new AdapterError("unavailable", "This adapter no longer has the held order; it was not recorded in Loyverse.");
        const held = JSON.parse(kept) as Held;
        const at = local(held.readyAt, conn.timeZone);
        const ready = `${at.date} ${hhmm(at.minutes)}`;
        const receipt: NewReceipt = {
          store_id: conn.storeId,
          order: orderName(o.key),
          source: "BizPlug",
          note: cap([`BizPlug pickup ${ready}, paid online (${[provider, reference].filter(Boolean).join(" ")}).`, `${held.customer.name}${held.customer.phone ? `, ${held.customer.phone}` : ""}, ${held.customer.email}`, held.note].filter(Boolean).join("\n"), 1000),
          line_items: held.lines.map((l) => ({
            variant_id: l.variantId,
            quantity: l.quantity,
            price: fromMinor(l.price, o.currency),
            ...(l.note ? { line_note: l.note } : {}),
            line_taxes: l.taxIds.map((t) => ({ id: t })),
            line_modifiers: l.options.map((x) => ({ modifier_option_id: x.id, price: fromMinor(x.price, o.currency) })),
          })),
          payments: [{ payment_type_id: conn.paymentTypeId, money_amount: fromMinor(o.total, o.currency), paid_at: isoSeconds(now()) }],
        };
        let made: Receipt;
        try {
          made = await client(conn).createReceipt(receipt);
        } catch (e) {
          // Loyverse refused the receipt as written (a 4xx), so certainly made nothing: BizPlug may try again.
          if (e instanceof Refused) throw new AdapterError("upstream_unavailable", `Loyverse refused the paid receipt (${e.answered}); the payment is not recorded yet.`);
          throw e;
        }
        await setJson(kit.store, `receipt:${o.key}`, made.receipt_number, RECEIPT_KEPT_MS);
        await kit.store.delete(`hold:${o.key}`).catch(() => undefined);
        return { state: "confirmed", order_reference: made.receipt_number };
      },
    });
    return json(200, answer);
  }

  /** §7.2: releases a hold. A paid order is a receipt in Loyverse: it is refunded there, not from the chat. */
  async function cancel(conn: Connected, id: string) {
    const o = orderOf(conn, id);
    if (await receiptOf(conn, o.key)) throw new AdapterError("unavailable", "This order is paid and recorded in Loyverse; the restaurant refunds it there.");
    await kit.store.set(`released:${o.key}`, "", 24 * 3600_000);
    await kit.store.delete(`hold:${o.key}`).catch(() => undefined);
    return json(200, { state: "released" });
  }

  const handle = createOrderApp<Connection>(kit, { connect, disconnected: (conn) => void cache.delete(conn.id), status, location, menu, quote, order, orderState, confirm, cancel });
  return { handle, cfg, kit, contract: "order/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "loyverse", create: (env, deps) => createAdapter(env, deps) };
