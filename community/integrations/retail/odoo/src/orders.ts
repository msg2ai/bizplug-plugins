/**
 * The order/1 adapter for Odoo (DRAFT contract: ../../kit/contracts/order-1.md), for any business that sells from
 * Odoo's Sales app: shops, florists, delis, grocers. Odoo Online (Custom plan) and Odoo 17, 18 and 19 self-hosted.
 *
 *   menu    product.product search_read (active, `sale_ok`, of the user's company), grouped by template, mapped by
 *           catalog.ts; `?q=` searches Odoo itself (name, internal reference), `?category=` its internal category
 *   quote   the basket's products read again from Odoo, priced from `lst_price`, taxed from their customer taxes
 *           (percentages, as Odoo works them out), signed; creates nothing in Odoo
 *   order   host_confirms: a quotation (sale.order in state draft) with the products at the signed prices, the
 *           customer as a contact, the pickup time as `commitment_date`, `client_order_ref` "bizplug-<offer key>" so a
 *           retry finds it. Odoo's own `amount_total` must be the signed total, else the quotation is deleted again.
 *           The business confirms it in Odoo (Confirm) and takes payment at pickup
 *   state   sale.order `state` (and `delivery_status` where Inventory is installed); cancel: action_cancel while it is
 *           still a quotation
 *
 * It keeps no connection, quote or order: the connection travels in its token, the quote in its signed offer, the
 * order in its id.
 */
import { AdapterError, bad, cap, contractOffers, createKit, createOrderApp, fromMinor, hhmm, isOpen, json, local, parseHours, placeOnce, readBasket, readCustomer, readMethod, readOrderExtras, toMinor, unknownOrder, type AdapterModule, type Basket, type Conn, type Day, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { checkBasket, MAX_ITEMS, menuOf, taxesOf, type Line } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { connectOdoo, readFields, type Connection } from "./connection.ts";
import { fromOdooDateTime, m2oId, odooDateTime, OdooClient, OdooError, ORDER_FIELDS, PRODUCT_FIELDS, TAX_FIELDS, type OOrder, type OProduct, type OTax, type OValue } from "./odoo.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["host_confirms"];
const MENU_TTL_MS = 5 * 60_000;
const MAX_CACHED = 2_000;
/** Variants read for the menu: more than this says `truncated`. */
const MAX_PRODUCTS = 1_000;
const SEARCH_PRODUCTS = 200;
const OFFER_MS = 10 * 60_000;
const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** What a customer typed, as words for Odoo's `ilike`: no wildcards. */
export const searchWords = (q: string) => q.replace(/[%_\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);

export function createOdooOrders(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "odoo", tokenPrefix: "odo" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; menu: ReturnType<typeof menuOf> & { truncated: boolean } }>();
  const client = (conn: Connected) => new OdooClient({ url: conn.url, db: conn.db, key: conn.key, transport: conn.transport, fetch: kit.fetch });

  /** An Odoo refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => {
    if (!(e instanceof OdooError)) return e;
    if (e.code === "access") return new AdapterError("unauthorized", "The Odoo user lost access to products or sales orders; give it Sales access and connect again.");
    return new AdapterError("upstream_unavailable", `Odoo refused the request (${e.message}).`);
  };
  const call = async <T>(conn: Connected, model: string, method: string, params: Record<string, unknown> = {}, write = false): Promise<T> => {
    try {
      return await client(conn).call<T>(model, method, params, write);
    } catch (e) {
      throw upstream(e);
    }
  };

  const saleable = (conn: Connected): unknown[] => [["sale_ok", "=", true], ["active", "=", true], "|", ["company_id", "=", false], ["company_id", "=", conn.companyId]];

  /** The products' attribute values and taxes, by id. */
  async function extras(conn: Connected, products: OProduct[]) {
    const valueIds = [...new Set(products.flatMap((p) => p.product_template_variant_value_ids ?? []))];
    const taxIds = [...new Set(products.flatMap((p) => p.taxes_id ?? []))];
    const [values, taxes] = await Promise.all([
      valueIds.length ? call<OValue[]>(conn, "product.template.attribute.value", "search_read", { domain: [["id", "in", valueIds]], fields: ["id", "name", "attribute_id"] }) : [],
      taxIds.length ? call<OTax[]>(conn, "account.tax", "search_read", { domain: [["id", "in", taxIds]], fields: TAX_FIELDS }) : [],
    ]);
    if (!Array.isArray(values) || !Array.isArray(taxes)) throw new AdapterError("upstream_unavailable", "Odoo's answer was not in the documented form.");
    return { values: new Map(values.map((v) => [v.id, v])), taxes: new Map(taxes.map((t) => [t.id, t])) };
  }

  async function readMenu(conn: Connected, search: { q?: string; category?: string } = {}) {
    const searching = Boolean(search.q || search.category);
    const hit = searching ? null : cache.get(conn.id);
    if (hit && now() - hit.at < MENU_TTL_MS && now() >= hit.at) return hit.menu;
    const words = search.q ? searchWords(search.q) : "";
    const domain = [
      ...saleable(conn),
      ...(words ? ["|", ["name", "ilike", words], ["default_code", "ilike", words]] : []),
      ...(search.category ? [["categ_id", "child_of", Number(search.category)]] : []),
    ];
    const limit = searching ? SEARCH_PRODUCTS : MAX_PRODUCTS;
    const products = await call<OProduct[]>(conn, "product.product", "search_read", { domain, fields: PRODUCT_FIELDS, order: "name, id", limit: limit + 1 });
    if (!Array.isArray(products)) throw new AdapterError("upstream_unavailable", "Odoo's products were not in the documented form.");
    const page = products.slice(0, limit);
    const { values, taxes } = await extras(conn, page);
    const mapped = menuOf(page, values, taxes, conn.companyId, conn.currency);
    const templates = new Set(page.map((p) => m2oId(p.product_tmpl_id)));
    const menu = { ...mapped, truncated: products.length > limit || templates.size > MAX_ITEMS };
    if (!searching) {
      cache.delete(conn.id);
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
      cache.set(conn.id, { at: now(), menu });
    }
    return menu;
  }

  async function status(conn: Connected) {
    const count = await call<number>(conn, "product.product", "search_count", { domain: saleable(conn) });
    const items = Number.isInteger(count) ? count : 0;
    return json(200, { ok: true, label: cap(`Odoo: ${conn.name} (${items} products)`, 120), items, billing: { state: "free" } });
  }

  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  async function location(conn: Connected) {
    const hours = hoursOf(conn);
    const { phone, ...a } = conn.address;
    return json(200, {
      id: `${new URL(conn.url).hostname}:${conn.companyId}`.slice(0, 64),
      name: conn.name,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(Object.keys(a).length ? { address: a } : {}),
      ...(phone ? { phone } : {}),
      ...(conn.website ? { website: conn.website } : {}),
      ...(hours ? { hours: DAYS.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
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
    const m = await readMenu(conn, { ...(q ? { q } : {}), ...(category ? { category } : {}) });
    return json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: m.prices_include_tax, categories: m.categories, items: m.items, ...(m.truncated ? { truncated: true } : {}) });
  }

  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    if (hours && !isOpen(hours, at, conn.timeZone)) return { reason: "closed" };
    return { at };
  }

  /** The company's tax rounding (Settings > Accounting > Rounding Method), read at each quote. */
  async function rounding(conn: Connected): Promise<"round_per_line" | "round_globally" | null> {
    const [co] = await call<{ tax_calculation_rounding_method?: unknown }[]>(conn, "res.company", "read", { ids: [conn.companyId], fields: ["tax_calculation_rounding_method"] });
    const r = co?.tax_calculation_rounding_method;
    return r === "round_per_line" || r === "round_globally" ? r : null;
  }

  /** The basket's products as Odoo has them now, checked, priced and taxed; or the problems, or why it cannot be said. */
  async function priced(conn: Connected, basket: Basket) {
    // A basket's ids are the menu's numbers; anything else is no product of this company.
    const templates = [...new Set(basket.items.filter((l) => /^\d{1,12}$/.test(l.item)).map((l) => Number(l.item)))];
    const products = templates.length ? await call<OProduct[]>(conn, "product.product", "search_read", { domain: [...saleable(conn), ["product_tmpl_id", "in", templates]], fields: PRODUCT_FIELDS, limit: 500 }) : [];
    if (!Array.isArray(products)) throw new AdapterError("upstream_unavailable", "Odoo's products were not in the documented form.");
    const { values, taxes } = await extras(conn, products);
    const checked = checkBasket(products, values, taxes, conn.companyId, basket, conn.currency);
    if (!checked.ok) return checked;
    const round = await rounding(conn);
    const tax = round ? taxesOf(checked.lines, round) : null;
    if (!tax) return { ok: true as const, lines: checked.lines, unknown: "The basket's taxes cannot be worked out exactly here (prices with and without tax, or the company's rounding method)." };
    return { ok: true as const, lines: checked.lines, subtotal: checked.subtotal, tax };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    if (basket.fulfilment.type !== "pickup") return json(200, { state: "unavailable", problems: [{ reason: "fulfilment_not_offered" }] });
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return json(200, { state: "unavailable", problems: [{ reason: time.reason }] });
    const p = await priced(conn, basket);
    if (!p.ok) return json(200, { state: "unavailable", problems: p.problems });
    if ("unknown" in p) return json(200, { state: "unknown", reason: p.unknown });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: p.lines.map(({ productId: _p, description: _d, mode: _m, ...l }) => l),
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: p.tax.included, subtotal: p.subtotal, charges: [], discounts: [], taxes: p.tax.taxes, total: p.tax.total },
      fulfilment: { ...basket.fulfilment, ready_at: iso(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  const orderRef = (conn: Connected, o: OOrder) => kit.refs.mint(conn, "order", [o.id]);
  const totalOf = (conn: Connected, o: OOrder) => (m2oId(o.currency_id) !== null && toMinor(o.amount_total, conn.currency) !== null ? toMinor(o.amount_total, conn.currency) : null);

  /** The customer as an Odoo contact: the one with this email, or a new one. */
  async function partnerFor(conn: Connected, customer: { name: string; email: string; phone?: string }): Promise<number> {
    const found = await call<{ id: number }[]>(conn, "res.partner", "search_read", { domain: [["email", "=ilike", customer.email]], fields: ["id"], limit: 1, order: "id" });
    if (Array.isArray(found) && Number.isInteger(found[0]?.id)) return found[0].id;
    const made = await client(conn).call<unknown>("res.partner", "create", { vals_list: [{ name: customer.name, email: customer.email, ...(customer.phone ? { phone: customer.phone } : {}) }] }, true);
    const id = Array.isArray(made) ? made[0] : made;
    if (!Number.isInteger(id)) throw new AdapterError("upstream_unavailable", "Odoo's answer to a new contact had no id.");
    return id as number;
  }

  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket: Basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extrasIn = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const signedReady = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    const ref = `bizplug-${key}`;
    const takeBack = async (o: OOrder): Promise<never> => {
      try {
        await client(conn).call("sale.order", "unlink", { ids: [o.id] }, true);
      } catch {
        // Not taken back: the claim is kept for a while (once.ts), and the retry tries again.
        throw new AdapterError("upstream_unavailable", "Odoo did not take back a quotation at another total; try again shortly.");
      }
      throw new AdapterError("unavailable", "The business's prices or taxes changed since the quote; ask for a new one.");
    };
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A quotation an earlier attempt made (its answer lost on the way) is found by its reference, not made twice.
        const found = await call<OOrder[]>(conn, "sale.order", "search_read", { domain: [["client_order_ref", "=", ref]], fields: ORDER_FIELDS, limit: 5 });
        const earlier = (Array.isArray(found) ? found : []).find((o) => o.state !== "cancel");
        if (earlier) {
          if (totalOf(conn, earlier) === signedTotal) return { state: "requested", id: orderRef(conn, earlier) };
          await takeBack(earlier);
        }
        const p = await priced(conn, basket);
        if (!p.ok) throw new AdapterError("unavailable", `Something in the basket is no longer available (${p.problems[0].reason}); ask for a new quote.`);
        if ("unknown" in p || p.tax.total !== signedTotal) throw new AdapterError("unavailable", "The business's prices or taxes changed since the quote; ask for a new one.");
        const partner = await partnerFor(conn, customer);
        const ready = Number.isNaN(signedReady) ? now() + conn.leadMinutes * 60_000 : Math.max(signedReady, now());
        const at = local(ready, conn.timeZone);
        const lines = p.lines.map((l: Line, i) => [0, 0, { product_id: l.productId, product_uom_qty: l.quantity, price_unit: fromMinor(l.unit_price, conn.currency), ...(extrasIn.lineNotes[i] ? { name: cap(`${l.description}\nNote: ${extrasIn.lineNotes[i]}`, 500) } : {}) }]);
        const note = cap([`Pickup ${at.date} ${hhmm(at.minutes)} (${conn.timeZone}), placed through BizPlug: the customer pays at pickup.`, extrasIn.note, customer.phone ? `Phone: ${customer.phone}` : ""].filter(Boolean).join("\n"), 1000);
        let made: unknown;
        try {
          made = await client(conn).call<unknown>(
            "sale.order",
            "create",
            { vals_list: [{ partner_id: partner, company_id: conn.companyId, client_order_ref: ref, origin: "BizPlug", commitment_date: odooDateTime(ready), order_line: [...lines, [0, 0, { display_type: "line_note", name: note }]] }] },
            true,
          );
        } catch (e) {
          // Odoo answered and refused: it made nothing.
          if (e instanceof OdooError) throw bad(`Odoo refused the order (${e.message}).`);
          throw e;
        }
        const id = Array.isArray(made) ? made[0] : made;
        if (!Number.isInteger(id)) throw new AdapterError("upstream_unavailable", "Odoo's answer to the order had no id.");
        const [o] = await call<OOrder[]>(conn, "sale.order", "read", { ids: [id as number], fields: ORDER_FIELDS });
        if (!o) throw new AdapterError("upstream_unavailable", "Odoo did not answer the order it made.");
        // The signed total is what the customer was told: a quotation Odoo totals otherwise is taken back.
        if (totalOf(conn, o) !== signedTotal) await takeBack(o);
        return { state: "requested", id: orderRef(conn, o) };
      },
    });
    return json(200, answer);
  }

  async function saleOrder(conn: Connected, id: string): Promise<(OOrder & { delivery?: string }) | null> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    const [o] = await call<OOrder[]>(conn, "sale.order", "search_read", { domain: [["id", "=", Number(parts[0])]], fields: ORDER_FIELDS, limit: 1 });
    if (!o) return null;
    if (o.state !== "sale" && o.state !== "done") return o;
    // Where Inventory is installed, `delivery_status` says whether the goods went out (picked up).
    try {
      const [d] = await client(conn).call<{ delivery_status?: unknown }[]>("sale.order", "read", { ids: [o.id], fields: ["delivery_status"] });
      return { ...o, ...(typeof d?.delivery_status === "string" ? { delivery: d.delivery_status } : {}) };
    } catch (e) {
      if (e instanceof OdooError) return o;
      throw e;
    }
  }

  /** Odoo's sale.order state in order/1's: a quotation is a request; a sales order accepted, delivered completed. */
  const stateOf = (o: (OOrder & { delivery?: string }) | null) => {
    if (!o || o.state === "cancel") return "cancelled";
    if (o.state === "draft" || o.state === "sent") return "requested";
    return o.delivery === "full" ? "completed" : "accepted";
  };

  async function orderState(conn: Connected, id: string) {
    const o = await saleOrder(conn, id);
    const updated = fromOdooDateTime(o?.write_date);
    return json(200, { id, state: stateOf(o), ...(!Number.isNaN(updated) ? { updated_at: iso(updated) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const o = await saleOrder(conn, id);
    const state = stateOf(o);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The business has already confirmed this order; contact it to change it.");
    try {
      await client(conn).call("sale.order", "action_cancel", { ids: [o!.id], context: { disable_cancel_warning: true } }, true);
    } catch (e) {
      throw e instanceof OdooError ? new AdapterError("unavailable", "Odoo did not cancel the quotation; contact the business.") : e;
    }
    const after = await saleOrder(conn, id);
    if (stateOf(after) !== "cancelled") throw new AdapterError("unavailable", "Odoo did not cancel the quotation; contact the business.");
    return json(200, { state: "cancelled" });
  }

  const handle = createOrderApp<Connection>(kit, {
    async connect(body) {
      const fields = readFields(body);
      const company = await connectOdoo(fields, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), ...company };
      const m = await readMenu(conn);
      if (!m.items.length) throw bad("This Odoo company has no product that can be sold to offer.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Odoo: ${company.name} (${company.currency}, prices ${m.prices_include_tax ? "include" : "exclude"} tax)`, 120) });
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
export const odoo: AdapterModule = { id: "odoo", create: (env, deps) => createOdooOrders(env, deps) };
