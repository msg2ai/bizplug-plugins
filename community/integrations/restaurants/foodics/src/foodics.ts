/**
 * Foodics API v5 client (https://apidocs.foodics.com, https://developers.foodics.com), one per connection.
 *
 * Access: a business's OAuth access token for a Foodics app (developers.foodics.com/guides/get-started). Foodics
 * creates the app, its scopes and a sandbox account on request (support@foodics.com); a business authorizes it in the
 * Foodics console and the token does not expire until the business revokes it. Every call sends
 * `Authorization: Bearer <token>`, `Accept` and `Content-Type: application/json`.
 *
 * Answers as documented: a list is `{ data: [...], links, meta }` with 50 objects a page (`page=`), filters as
 * `filter[name]=value` and related objects as `include=a,b`; 401 no valid token, 403 no permission (a scope), 404,
 * 422 invalid data (`{ message, errors: { field: [..] } }`), 429 too many attempts (`retry-after`), 500, 503. The rate
 * limit is 90 requests a minute per token and IP; repeated 401/403 answers get the IP blocked for an hour, so a
 * refusal is never retried here.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An answer Foodics refused that the contract has no word for (404, 422); the caller decides. */
export class FoodicsError extends Error {
  readonly status: number;
  readonly errors: Record<string, string[]>;
  constructor(status: number, message: string, errors: Record<string, string[]> = {}) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

/** BizPlug waits 8 seconds for a read: a menu page, the settings and a calculation fit. */
const TIMEOUT_MS = 4_000;
const RECONNECT = "Foodics refused the access token (revoked or not valid); connect again with a new one.";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

export class FoodicsClient {
  private readonly api: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, token: string, fetchImpl: FetchLike) {
    this.api = api;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /** One call. Throws AdapterError for what the contract can say (401, 403, 429, 5xx, no answer), FoodicsError for 404 and 422. */
  async call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Foodics did not answer in time.");
    }
    const data = (await bodyOf(res)) as { message?: unknown; errors?: unknown } | null;
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 403) throw new AdapterError("unauthorized", "Foodics refused the request: the app lacks a scope it needs (README: Connecting a business); ask Foodics to add it and connect again.");
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new AdapterError("upstream_unavailable", "Foodics' rate limit was reached; try again shortly.", Number.isFinite(after) && after > 0 ? Math.min(after, 60) : 30);
    }
    if (res.status === 404 || res.status === 422) {
      const errors = data && typeof data.errors === "object" && data.errors && !Array.isArray(data.errors) ? (data.errors as Record<string, string[]>) : {};
      throw new FoodicsError(res.status, typeof data?.message === "string" ? data.message.slice(0, 200) : `Foodics answered ${res.status}.`, errors);
    }
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Foodics answered ${res.status}.`);
    if (!data || typeof data !== "object") throw new AdapterError("upstream_unavailable", "Foodics' answer was not in the documented form.");
    return data as T;
  }

  /** GET of a list, page by page (50 a page), at most `pages` pages. `more` is true when Foodics has further pages. */
  async list<T>(path: string, params: Record<string, string>, pages: number): Promise<{ rows: T[]; more: boolean }> {
    const rows: T[] = [];
    for (let page = 1; page <= pages; page++) {
      const q = new URLSearchParams({ ...params, page: String(page) });
      const r = await this.call<{ data?: unknown; links?: { next?: string | null }; meta?: { current_page?: number; last_page?: number } }>("GET", `${path}?${q}`);
      if (!Array.isArray(r.data)) throw new AdapterError("upstream_unavailable", "Foodics' list was not in the documented form.");
      rows.push(...(r.data as T[]));
      const last = typeof r.meta?.last_page === "number" ? r.meta.last_page : page;
      if (!r.links?.next && page >= last) return { rows, more: false };
      if (page === pages) return { rows, more: true };
    }
    return { rows, more: false };
  }

  whoami = () => this.call<{ data?: FWhoami } & FWhoami>("GET", "/whoami").then((r) => r.data ?? r);
  settings = () => this.call<{ data?: FSettings }>("GET", "/settings").then((r) => r.data ?? {});
  branch = (id: string) => this.call<{ data?: FBranch }>("GET", `/branches/${encodeURIComponent(id)}`).then((r) => r.data ?? null);
  branches = (filter: Record<string, string> = {}) => this.list<FBranch>("/branches", Object.fromEntries(Object.entries(filter).map(([k, v]) => [`filter[${k}]`, v])), 4).then((r) => r.rows);
  calculate = (input: unknown) => this.call<{ data?: FCalculated } & FCalculated>("POST", "/orders_calculator", input).then((r) => r.data ?? r);
  createOrder = (input: unknown) => this.call<{ data?: FOrder }>("POST", "/orders", input).then((r) => r.data ?? null);
  /** The Get Order sample answers `{ "order": ... }`, the others `{ "data": ... }`: both are read. */
  order = (id: string) => this.call<{ data?: FOrder; order?: FOrder }>("GET", `/orders/${encodeURIComponent(id)}`).then((r) => r.data ?? r.order ?? null);
  /** Declines an order Foodics still has as pending (status 3; "You can only decline pending orders" otherwise). */
  decline = (id: string) => this.call<{ data?: FOrder }>("PUT", `/orders/${encodeURIComponent(id)}`, { status: 3 }).then((r) => r.data ?? null);
}

/** The includes a product needs for the menu: its category, its branch prices and stock, its modifiers and their options. */
export const PRODUCT_INCLUDE = "category,branches,modifiers.options.branches";

// The fields this adapter reads, as documented (apidocs.foodics.com: Whoami, Settings, Branches, Products, Orders).
export type FWhoami = { scopes?: string[]; business?: { id?: string; name?: string; country_iso_code?: string; is_blocked?: boolean } };
export type FSettings = {
  business_currency?: string;
  business_name?: string;
  /** An offset such as "+03:00", not an IANA zone. */
  business_timezone?: string;
  tax_inclusive_pricing?: boolean;
  final_price_rounding_method?: "none" | "average" | "up" | "down";
  final_price_rounding_level?: number;
};
export type FBranch = { id: string; name?: string; reference?: string; phone?: string | null; address?: string | null; receives_online_orders?: boolean; deleted_at?: string | null; pivot?: { price?: number | null; is_active?: boolean; is_in_stock?: boolean } };
export type FOption = { id: string; name?: string; sku?: string; is_active?: boolean; is_in_stock?: boolean; price?: number | null; index?: number; deleted_at?: string | null; branches?: FBranch[] };
export type FModifier = {
  id: string;
  name?: string;
  is_ready?: boolean;
  deleted_at?: string | null;
  options?: FOption[];
  pivot?: { unique_options?: boolean; minimum_options?: number; maximum_options?: number; free_options?: number; default_options_ids?: string[]; excluded_options_ids?: string[]; index?: number };
};
export type FProduct = {
  id: string;
  sku?: string;
  name?: string;
  description?: string | null;
  image?: string | null;
  is_active?: boolean;
  is_ready?: boolean;
  is_non_revenue?: boolean;
  /** 1 preset, 2 open price. */
  pricing_method?: number;
  /** 1 unit, 2 weight. */
  selling_method?: number;
  price?: number | null;
  deleted_at?: string | null;
  category?: { id: string; name?: string; image?: string | null; deleted_at?: string | null } | null;
  branches?: FBranch[];
  modifiers?: FModifier[];
};
export type FTax = { id?: string; rate?: number; amount?: number };
export type FCalcOption = { modifier_option_id?: string; quantity?: number; unit_price?: number; total_price?: number; taxes?: FTax[] };
export type FCalcProduct = { product_id?: string; quantity?: number; unit_price?: number; total_price?: number; discount_amount?: number; taxes?: FTax[]; options?: FCalcOption[] };
export type FCalculated = { products?: FCalcProduct[]; charges?: unknown[]; combos?: unknown[]; subtotal_price?: number; discount_amount?: number; rounding_amount?: number; total_price?: number };
/** Order statuses: 1 pending, 2 active, 3 declined, 4 closed, 5 returned, 6 joined, 7 void, 8 draft. */
export type FOrder = { id: string; reference?: string | null; type?: number; status?: number; total_price?: number; updated_at?: string; branch?: { id?: string } | null; branch_id?: string };
