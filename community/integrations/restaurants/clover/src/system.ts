/**
 * Clover REST API v3 client (https://docs.clover.com/dev/reference), one per connection.
 *
 *   Authorization: Bearer <token>     a merchant-specific API token (README: Connecting a merchant)
 *   User-Agent                        required on every call by Clover's reference pages
 *   GET    /v3/merchants/{mId}                                   { id, name }
 *   GET    /v3/merchants/{mId}/properties                        { defaultCurrency, timezone, vat, ... }
 *   GET    /v3/merchants/{mId}/address                           { address1, address2, city, state, zip, country }
 *   GET    /v3/merchants/{mId}/categories?limit&offset           { elements: [ { id, name, sortOrder, deleted } ] }
 *   GET    /v3/merchants/{mId}/modifier_groups?expand=modifiers  { elements: [ { id, name, minRequired, maxAllowed, modifiers } ] }
 *   GET    /v3/merchants/{mId}/items?expand=categories,modifierGroups,taxRates&limit&offset
 *                                                                { elements: [Item] }   (limit at most 1000)
 *   GET    /v3/merchants/{mId}/order_types                       { elements: [ { id, label, isDefault, isHidden, isDeleted, systemOrderTypeId } ] }
 *   POST   /v3/merchants/{mId}/atomic_order/checkouts            { orderCart } -> { total, subtotal, totalTaxAmount, taxSummaries, isVat }
 *                                                                (computes the totals Clover would charge; creates nothing)
 *   POST   /v3/merchants/{mId}/atomic_order/orders               { orderCart } -> Order (the order, with its totals)
 *   GET    /v3/merchants/{mId}/orders?filter=title=...           { elements: [Order] }
 *   GET    /v3/merchants/{mId}/orders/{orderId}                  Order
 *   POST   /v3/merchants/{mId}/orders/{orderId}                  update (here only `state: "open"`)
 *   DELETE /v3/merchants/{mId}/orders/{orderId}                  200
 *
 * Amounts are integers in cents. Expanded collections are read as Clover answers them, `{ elements: [...] }`, and
 * also as a plain array (the OpenAPI schemas write them so).
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for an order; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const PAGE = 1000;
const MAX_PAGES = 3;
const USER_AGENT = "BizPlug-Clover-Adapter/0.1 (+https://github.com/msg2ai/bizplug-plugins)";

export type Merchant = { id: string; name: string };
export type Properties = { defaultCurrency?: string; timezone?: string; vat?: boolean };
export type Address = { address1?: string; address2?: string; city?: string; state?: string; zip?: string; country?: string };
export type Category = { id: string; name?: string; sortOrder?: number; deleted?: boolean };
export type Modifier = { id: string; name?: string; available?: boolean; price?: number };
export type ModifierGroup = { id: string; name?: string; minRequired?: number | null; maxAllowed?: number | null; sortOrder?: number; modifiers: Modifier[] };
export type TaxRate = { id?: string; name?: string; rate?: number; taxAmount?: number };
export type Item = {
  id: string;
  name?: string;
  hidden?: boolean;
  available?: boolean;
  price?: number;
  priceType?: "FIXED" | "VARIABLE" | "PER_UNIT";
  sku?: string;
  categories: { id: string }[];
  modifierGroups: { id: string }[];
  taxRates: TaxRate[];
};
export type OrderType = { id: string; label?: string; isDefault?: boolean; isHidden?: boolean; isDeleted?: boolean; systemOrderTypeId?: string };
export type Order = { id: string; total?: number; paymentState?: string; state?: string | null; title?: string; deletedTimestamp?: number | null; modifiedTime?: number; createdTime?: number };
export type Totals = { total: number; subtotal: number; totalTaxAmount: number; isVat: boolean; taxSummaries: { name?: string; amount?: number }[] };

/** One line item of an order cart: Clover has no quantity on a line, so a quantity is that many line items. */
export type CartLine = { item: { id: string }; note?: string; modifications?: { modifier: { id: string } }[] };
export type OrderCart = { lineItems: CartLine[]; orderType?: { id: string }; currency?: string; title?: string; note?: string; groupLineItems?: boolean };

/** Clover answered and said no (a 4xx other than 401/403/429): it did nothing. The caller says what it means. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Clover refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Clover's ${what} was not in the documented form.`);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const int = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : undefined);
/** An expanded collection: `{ elements: [...] }` as Clover answers, or a plain array. */
export const elements = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : record(v) && Array.isArray(v.elements) ? v.elements : []).filter(record);
const refs = (v: unknown) => elements(v).filter((x) => typeof x.id === "string").map((x) => ({ id: x.id as string }));

export class CloverClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly token: string;
  private readonly base: string;
  constructor(deps: { api: string; fetch: FetchLike }, merchantId: string, token: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.token = token;
    this.base = `/v3/merchants/${encodeURIComponent(merchantId)}`;
  }

  /** One call: the answer as JSON; `unauthorized` (401, 403) or Refused (other 4xx) when Clover said no; else 503. */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${this.base}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", "user-agent": USER_AGENT, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the merchant's token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Clover did not answer in time.");
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", "Clover refused the saved API token; make a new one in the Clover Dashboard and connect again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Clover's rate limit was reached; try again shortly.", 30);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Clover answered ${res.status}.`);
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new AdapterError("upstream_unavailable", "Clover's answer was not JSON.");
    }
  }

  /** Every element of a list endpoint, up to 3 pages of 1,000. */
  private async all(path: string, query: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ ...query, limit: String(PAGE), offset: String(page * PAGE) });
      const r = await this.call("GET", `${path}?${q}`);
      if (!record(r) || !Array.isArray(r.elements)) throw broken("list");
      const rows = elements(r);
      out.push(...rows);
      if (r.elements.length < PAGE) break;
    }
    return out;
  }

  async merchant(): Promise<Merchant> {
    const r = await this.call("GET", "");
    if (!record(r) || typeof r.id !== "string") throw broken("merchant");
    return { id: r.id, name: str(r.name) ?? "" };
  }

  async properties(): Promise<Properties> {
    const r = await this.call("GET", "/properties");
    if (!record(r)) throw broken("merchant properties");
    return { ...(str(r.defaultCurrency) ? { defaultCurrency: r.defaultCurrency as string } : {}), ...(str(r.timezone) ? { timezone: r.timezone as string } : {}), vat: r.vat === true };
  }

  async address(): Promise<Address> {
    const r = await this.call("GET", "/address").catch((e) => (e instanceof Refused && e.answered === 404 ? {} : Promise.reject(e)));
    if (!record(r)) return {};
    return Object.fromEntries(["address1", "address2", "city", "state", "zip", "country"].filter((k) => typeof r[k] === "string").map((k) => [k, r[k]])) as Address;
  }

  async categories(): Promise<Category[]> {
    return (await this.all("/categories")).filter((c) => typeof c.id === "string").map((c) => ({ id: c.id as string, ...(str(c.name) ? { name: c.name as string } : {}), ...(int(c.sortOrder) !== undefined ? { sortOrder: c.sortOrder as number } : {}), deleted: c.deleted === true }));
  }

  async modifierGroups(): Promise<ModifierGroup[]> {
    return (await this.all("/modifier_groups", { expand: "modifiers" }))
      .filter((g) => typeof g.id === "string")
      .map((g) => ({
        id: g.id as string,
        ...(str(g.name) ? { name: g.name as string } : {}),
        minRequired: int(g.minRequired) ?? null,
        maxAllowed: int(g.maxAllowed) ?? null,
        ...(int(g.sortOrder) !== undefined ? { sortOrder: g.sortOrder as number } : {}),
        modifiers: elements(g.modifiers)
          .filter((m) => typeof m.id === "string")
          .map((m) => ({ id: m.id as string, ...(str(m.name) ? { name: m.name as string } : {}), available: m.available !== false, ...(int(m.price) !== undefined ? { price: m.price as number } : {}) })),
      }));
  }

  async items(): Promise<Item[]> {
    return (await this.all("/items", { expand: "categories,modifierGroups,taxRates" }))
      .filter((i) => typeof i.id === "string")
      .map((i) => ({
        id: i.id as string,
        ...(str(i.name) ? { name: i.name as string } : {}),
        hidden: i.hidden === true,
        available: i.available !== false,
        ...(int(i.price) !== undefined ? { price: i.price as number } : {}),
        ...(["FIXED", "VARIABLE", "PER_UNIT"].includes(i.priceType as string) ? { priceType: i.priceType as Item["priceType"] } : {}),
        ...(str(i.sku) ? { sku: i.sku as string } : {}),
        categories: refs(i.categories),
        modifierGroups: refs(i.modifierGroups),
        taxRates: elements(i.taxRates).map((t) => ({ ...(str(t.id) ? { id: t.id as string } : {}), ...(str(t.name) ? { name: t.name as string } : {}), ...(int(t.rate) !== undefined ? { rate: t.rate as number } : {}), ...(int(t.taxAmount) !== undefined ? { taxAmount: t.taxAmount as number } : {}) })),
      }));
  }

  async orderTypes(): Promise<OrderType[]> {
    return (await this.all("/order_types"))
      .filter((t) => typeof t.id === "string")
      .map((t) => ({ id: t.id as string, ...(str(t.label) ? { label: t.label as string } : {}), isDefault: t.isDefault === true, isHidden: t.isHidden === true, isDeleted: t.isDeleted === true, ...(str(t.systemOrderTypeId) ? { systemOrderTypeId: t.systemOrderTypeId as string } : {}) }));
  }

  /** What Clover would charge for this cart (its own tax and totals); it creates nothing. */
  async checkout(cart: OrderCart): Promise<Totals> {
    const r = await this.call("POST", "/atomic_order/checkouts", { orderCart: cart });
    if (!record(r) || int(r.total) === undefined) throw broken("checkout");
    const total = r.total as number;
    return {
      total,
      subtotal: int(r.subtotal) ?? total,
      totalTaxAmount: int(r.totalTaxAmount) ?? 0,
      isVat: r.isVat === true,
      taxSummaries: elements(r.taxSummaries).map((t) => ({ ...(str(t.name) ? { name: t.name as string } : {}), ...(int(t.amount) !== undefined ? { amount: t.amount as number } : {}) })),
    };
  }

  createOrder(cart: OrderCart): Promise<Order> {
    return this.call("POST", "/atomic_order/orders", { orderCart: cart }).then(orderOf);
  }
  order(id: string): Promise<Order> {
    return this.call("GET", `/orders/${encodeURIComponent(id)}`).then(orderOf);
  }
  /** Orders with exactly this title (the `filter` of GET /orders), newest first as Clover lists them. */
  async ordersTitled(title: string): Promise<Order[]> {
    const r = await this.call("GET", `/orders?${new URLSearchParams({ filter: `title=${title}`, limit: "20" })}`);
    if (!record(r) || !Array.isArray(r.elements)) throw broken("list of orders");
    return elements(r).flatMap((o) => (typeof o.id === "string" ? [orderOf(o)] : []));
  }
  /** Clover's REST orders carry `state` for display only; an order made by the API shows on the devices as "open". */
  open(id: string): Promise<unknown> {
    return this.call("POST", `/orders/${encodeURIComponent(id)}`, { state: "open" });
  }
  deleteOrder(id: string): Promise<unknown> {
    return this.call("DELETE", `/orders/${encodeURIComponent(id)}`);
  }
}

function orderOf(r: unknown): Order {
  if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9]{1,40}$/.test(r.id)) throw broken("order");
  return {
    id: r.id,
    ...(int(r.total) !== undefined ? { total: r.total as number } : {}),
    ...(str(r.paymentState) ? { paymentState: r.paymentState as string } : {}),
    state: str(r.state) ?? null,
    ...(str(r.title) ? { title: r.title as string } : {}),
    deletedTimestamp: int(r.deletedTimestamp) ?? null,
    ...(int(r.modifiedTime) !== undefined ? { modifiedTime: r.modifiedTime as number } : {}),
    ...(int(r.createdTime) !== undefined ? { createdTime: r.createdTime as number } : {}),
  };
}
