/**
 * Loyverse API v1.0 client (https://developer.loyverse.com/docs/, its OpenAPI file API-Reference__v1.0.yaml), one per
 * connection. Only the calls this adapter makes, with the documented field names.
 *
 *   Authorization: Bearer <personal access token>      (Authorization: Personal access tokens)
 *   GET  /merchant/                    { id, business_name, country, currency: { code, decimal_places } }
 *   GET  /stores                       { stores: [Store] }              Store { id, name, address, city, postal_code, country, phone_number, deleted_at }
 *   GET  /categories                   { categories: [ { id, name, deleted_at } ], cursor? }
 *   GET  /items?items_ids=&limit=&cursor=
 *                                      { items: [Item], cursor? }       Item { id, item_name, description, category_id,
 *                                      sold_by_weight, tax_ids, modifiers_ids, image_url, option1_name..option3_name,
 *                                      variants: [ { variant_id, sku, option1_value..option3_value, default_pricing_type,
 *                                      default_price, stores: [ { store_id, pricing_type, price, available_for_sale } ] } ] }
 *   GET  /modifiers                    { modifiers: [ { id, name, position, stores, modifier_options: [ { id, name, price, position } ] } ] }
 *   GET  /taxes                        { taxes: [ { id, type: INCLUDED | ADDED, name, rate, stores } ] }
 *   GET  /payment_types                { payment_types: [ { id, name, type, stores } ] }
 *   GET  /receipts?order=&store_id=    { receipts: [Receipt], cursor? }
 *   GET  /receipts/{receipt_number}    Receipt { receipt_number, receipt_type, order, cancelled_at, total_money, ... }
 *   POST /receipts                     Receipt: "Create a sales receipt" (store_id, order, source, note, line_items, payments)
 *
 * Lists are paged with `limit` (at most 250) and `cursor`; the last page has no cursor (Pagination). Soft-deleted
 * records are left out unless `show_deleted=true` (Soft deletion). Errors: { errors: [ { code, details, field } ] };
 * 401 a refused token, 402 a lapsed subscription, 429 the rate limit (300 requests in 300 seconds per account).
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for an order; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const PAGE = 250;
/** 4 pages of 250 items: more than the 500 a menu may answer, never more calls than that. */
const MAX_PAGES = 4;

export type Merchant = { id?: string; business_name?: string; country?: string; currency?: { code?: string; decimal_places?: number } };
export type Store = { id: string; name?: string; address?: string | null; city?: string | null; state?: string | null; postal_code?: string | null; country?: string | null; phone_number?: string | null; deleted_at?: string | null };
export type Category = { id: string; name?: string; deleted_at?: string | null };
export type StoreOverride = { store_id?: string; pricing_type?: "FIXED" | "VARIABLE"; price?: number | null; available_for_sale?: boolean };
export type Variant = { variant_id: string; item_id?: string; sku?: string | null; option1_value?: string | null; option2_value?: string | null; option3_value?: string | null; default_pricing_type?: "FIXED" | "VARIABLE"; default_price?: number | null; stores?: StoreOverride[]; deleted_at?: string | null };
export type Item = {
  id: string;
  item_name?: string;
  description?: string | null;
  category_id?: string | null;
  sold_by_weight?: boolean;
  tax_ids?: string[];
  modifiers_ids?: string[];
  image_url?: string | null;
  option1_name?: string | null;
  option2_name?: string | null;
  option3_name?: string | null;
  variants?: Variant[];
  deleted_at?: string | null;
};
export type ModifierOption = { id: string; name?: string; price?: number | null; position?: number; deleted_at?: string | null };
export type Modifier = { id: string; name?: string; position?: number; stores?: string[]; modifier_options?: ModifierOption[]; deleted_at?: string | null };
export type Tax = { id: string; type?: "INCLUDED" | "ADDED"; name?: string; rate?: number; stores?: string[]; deleted_at?: string | null };
export type PaymentType = { id: string; name?: string; type?: string; stores?: string[]; deleted_at?: string | null };
export type Receipt = { receipt_number: string; receipt_type?: "SALE" | "REFUND"; order?: string | null; cancelled_at?: string | null; total_money?: number; updated_at?: string; store_id?: string };
export type NewReceipt = {
  store_id: string;
  order: string;
  source: string;
  note: string;
  line_items: { variant_id: string; quantity: number; price: number; line_note?: string; line_taxes: { id: string }[]; line_modifiers: { modifier_option_id: string; price: number }[] }[];
  payments: { payment_type_id: string; money_amount: number; paid_at: string }[];
};

/** Loyverse answered and said no (a 4xx other than 401 and 402): it did nothing. The caller says what it means. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Loyverse refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Loyverse's ${what} was not in the documented form.`);
const withId = <T>(rows: unknown, key = "id"): T[] => (Array.isArray(rows) ? rows.filter((r) => record(r) && typeof r[key] === "string") : []) as T[];

export class LoyverseClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly token: string;
  constructor(deps: { api: string; fetch: FetchLike }, token: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.token = token;
  }

  /** One call: the answer as JSON; `unauthorized` (401), `payment_required` (402), Refused (other 4xx); else 503. */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Loyverse did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "Loyverse refused the saved access token; make a new one in Loyverse and connect again.");
    if (res.status === 402) throw new AdapterError("payment_required", "Loyverse says this account's subscription has lapsed.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Loyverse's rate limit was reached; try again shortly.", 30);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Loyverse answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Loyverse's answer was not JSON.");
    }
  }

  /** Every row of a paged list (Pagination: `limit`, `cursor`), at most MAX_PAGES pages. */
  private async list<T>(path: string, key: string, query: Record<string, string> = {}, idKey = "id"): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ ...query, limit: String(PAGE), ...(cursor ? { cursor } : {}) });
      const r = await this.call("GET", `${path}?${q}`);
      if (!record(r) || !Array.isArray(r[key])) throw broken(`list of ${key}`);
      out.push(...withId<T>(r[key], idKey));
      cursor = typeof r.cursor === "string" && r.cursor ? r.cursor : undefined;
      if (!cursor) break;
    }
    return out;
  }

  async merchant(): Promise<Merchant> {
    const r = await this.call("GET", "/merchant/");
    if (!record(r) || !record(r.currency) || typeof r.currency.code !== "string") throw broken("merchant");
    return r as Merchant;
  }

  stores = () => this.list<Store>("/stores", "stores");
  categories = () => this.list<Category>("/categories", "categories");
  /** Items with their variants; `ids` reads only those (items_ids, comma-separated). */
  items = (ids?: string[]) => this.list<Item>("/items", "items", ids?.length ? { items_ids: ids.join(",") } : {});
  modifiers = () => this.list<Modifier>("/modifiers", "modifiers");
  taxes = () => this.list<Tax>("/taxes", "taxes");
  paymentTypes = () => this.list<PaymentType>("/payment_types", "payment_types");

  /** Receipts marked with this order name in this store (the `order` and `store_id` filters). */
  receiptsByOrder = (order: string, storeId: string) => this.list<Receipt>("/receipts", "receipts", { order, store_id: storeId }, "receipt_number");

  /** One receipt, or null when Loyverse has none by that number. */
  async receipt(number: string): Promise<Receipt | null> {
    try {
      const r = await this.call("GET", `/receipts/${encodeURIComponent(number)}`);
      if (!record(r) || typeof r.receipt_number !== "string") throw broken("receipt");
      return r as Receipt;
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) return null;
      throw e;
    }
  }

  /** POST /receipts: a sales receipt, paid by the one payment it carries. */
  async createReceipt(input: NewReceipt): Promise<Receipt> {
    const r = await this.call("POST", "/receipts", input);
    if (!record(r) || typeof r.receipt_number !== "string") throw broken("new receipt");
    return r as Receipt;
  }
}
