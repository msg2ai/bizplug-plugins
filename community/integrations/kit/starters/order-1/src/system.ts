/**
 * The client for Starter Shop's API: the one file that is all about the shop system. Each method is one question the
 * adapter asks. Rewrite their insides for your system, and write next to each which page of its documentation says
 * so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Shop is imaginary. Its API, as test/helpers.ts answers it (amounts are decimals in the major unit, "129.00"):
 *
 *   Authorization: Bearer <the business's API key>
 *   GET    /v1/shop                       { id, name, currency, timezone, prices_include_tax, address?, phone? }
 *   GET    /v1/collections                [ { id, title } ]
 *   GET    /v1/products?page=&search=&collection=
 *                                         { products: [Product], next_page: number | null }, 100 to a page
 *   GET    /v1/products/{id}              Product                                                     404: none
 *   POST   /v1/orders                     201 Order (status "pending", or "reserved" with reserved_until) 409: stock
 *   GET    /v1/orders/{id}                Order
 *   POST   /v1/orders/{id}/pay            Order (status "paid")                                409: reservation over
 *   DELETE /v1/orders/{id}                Order (status "cancelled")                        409: accepted or paid
 *
 *   Product  { id, title, description?, collection_ids, images, active, price, sku?, stock: number | null,
 *              variants: [ { id, title, price, sku?, stock, options: { Colour: "Black" }, image? } ],
 *              add_ons: [ { id, name, price } ] }                      stock null: not counted (sold without limit)
 *   Order    { id, status: pending | reserved | paid | accepted | ready | collected | declined | cancelled,
 *              total, reserved_until?, updated_at }
 */
import { AdapterError, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for an order; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;

export type Shop = { id: string; name: string; currency: string; timezone: string; prices_include_tax: boolean; address?: Record<string, unknown>; phone?: string };
export type Collection = { id: string; title: string };
export type Variant = { id: string; title: string; price: unknown; sku?: string; stock: number | null; options: Record<string, string>; image?: string };
export type AddOn = { id: string; name: string; price: unknown };
export type Product = { id: string; title: string; description?: string; collection_ids: string[]; images: string[]; active: boolean; price: unknown; sku?: string; stock: number | null; variants: Variant[]; add_ons: AddOn[] };
export type Order = { id: string; status: "pending" | "reserved" | "paid" | "accepted" | "ready" | "collected" | "declined" | "cancelled"; total: unknown; reserved_until?: string; updated_at?: string };
export type NewOrder = {
  lines: { product_id: string; variant_id?: string; add_on_ids: string[]; quantity: number; note?: string }[];
  customer: { name: string; email: string; phone?: string };
  pickup_at: string;
  note: string;
  status: "pending" | "reserved";
  reserve_minutes?: number;
};

/** The shop system answered and said no (a 4xx): it did nothing. src/app.ts says what a 404 or a 409 means. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Shop refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Shop's ${what} was not in the documented form.`);
const stockOf = (v: unknown) => (Number.isInteger(v) ? Math.max(0, v as number) : null);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export class ShopClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly apiKey: string;
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.apiKey = apiKey;
  }

  /** One call: the answer as JSON; `unauthorized` (401) or Refused (other 4xx) when the system said no; else 503. */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Shop did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "Starter Shop refused the saved API key; connect the shop again.");
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Shop answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Shop's answer was not JSON.");
    }
  }

  async shop(): Promise<Shop> {
    const r = await this.call("GET", "/v1/shop");
    if (!record(r) || typeof r.id !== "string" || typeof r.name !== "string" || typeof r.currency !== "string" || typeof r.timezone !== "string") throw broken("shop");
    return { id: r.id, name: r.name, currency: r.currency, timezone: r.timezone, prices_include_tax: r.prices_include_tax === true, ...(record(r.address) ? { address: r.address } : {}), ...(str(r.phone) ? { phone: r.phone as string } : {}) };
  }

  async collections(): Promise<Collection[]> {
    const r = await this.call("GET", "/v1/collections");
    if (!Array.isArray(r)) throw broken("collections");
    return r.filter((c): c is Collection => record(c) && typeof c.id === "string" && typeof c.title === "string");
  }

  /** One page of active and inactive products, found by words and a collection when given. */
  async products(page: number, search: { q?: string; category?: string } = {}): Promise<{ products: Product[]; next: number | null }> {
    const q = new URLSearchParams({ page: String(page), ...(search.q ? { search: search.q } : {}), ...(search.category ? { collection: search.category } : {}) });
    const r = await this.call("GET", `/v1/products?${q}`);
    if (!record(r) || !Array.isArray(r.products)) throw broken("list of products");
    return { products: r.products.map(productOf).filter((p): p is Product => p !== null), next: Number.isInteger(r.next_page) ? (r.next_page as number) : null };
  }

  /** One product as it is now (on sale, stock, price), or null when the shop has none by that id. */
  async product(id: string): Promise<Product | null> {
    try {
      return productOf(await this.call("GET", `/v1/products/${encodeURIComponent(id)}`));
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) return null;
      throw e;
    }
  }

  /** Refused(409) when a product no longer has the stock asked. */
  createOrder(input: NewOrder): Promise<Order> {
    return this.call("POST", "/v1/orders", input).then(orderOf);
  }
  order(id: string): Promise<Order> {
    return this.call("GET", `/v1/orders/${encodeURIComponent(id)}`).then(orderOf);
  }
  /** Paying a paid order answers it again. Refused(409) when the reservation is over. */
  pay(id: string, payment: { reference: string; amount: number }): Promise<Order> {
    return this.call("POST", `/v1/orders/${encodeURIComponent(id)}/pay`, payment).then(orderOf);
  }
  /** Refused(409) once the shop accepted the order or it was paid. */
  cancel(id: string): Promise<Order> {
    return this.call("DELETE", `/v1/orders/${encodeURIComponent(id)}`).then(orderOf);
  }
}

/** A product as documented, or null (left out) when it lacks an id, a title or its lists. */
function productOf(p: unknown): Product | null {
  if (!record(p) || typeof p.id !== "string" || typeof p.title !== "string" || !Array.isArray(p.variants)) return null;
  const variants = p.variants.filter(record).filter((v) => typeof v.id === "string" && typeof v.title === "string");
  return {
    id: p.id,
    title: p.title,
    ...(str(p.description) ? { description: p.description as string } : {}),
    collection_ids: Array.isArray(p.collection_ids) ? p.collection_ids.filter((c): c is string => typeof c === "string") : [],
    images: Array.isArray(p.images) ? p.images.filter((i): i is string => typeof i === "string") : [],
    active: p.active === true,
    price: p.price,
    ...(str(p.sku) ? { sku: p.sku as string } : {}),
    stock: stockOf(p.stock),
    variants: variants.map((v) => ({
      id: v.id as string,
      title: v.title as string,
      price: v.price,
      ...(str(v.sku) ? { sku: v.sku as string } : {}),
      stock: stockOf(v.stock),
      options: record(v.options) ? (Object.fromEntries(Object.entries(v.options).filter(([, x]) => typeof x === "string")) as Record<string, string>) : {},
      ...(str(v.image) ? { image: v.image as string } : {}),
    })),
    add_ons: Array.isArray(p.add_ons) ? p.add_ons.filter((a): a is AddOn => record(a) && typeof a.id === "string" && typeof a.name === "string") : [],
  };
}

const STATUSES = ["pending", "reserved", "paid", "accepted", "ready", "collected", "declined", "cancelled"];
function orderOf(r: unknown): Order {
  if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || !STATUSES.includes(r.status as string)) throw broken("order");
  if (r.status === "reserved" && Number.isNaN(Date.parse(String(r.reserved_until)))) throw broken("order");
  return { id: r.id, status: r.status as Order["status"], total: r.total, ...(str(r.reserved_until) ? { reserved_until: r.reserved_until as string } : {}), ...(str(r.updated_at) ? { updated_at: r.updated_at as string } : {}) };
}
