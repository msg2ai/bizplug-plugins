/**
 * BigCommerce REST Management API client (https://docs.bigcommerce.com/developer/api-reference/rest/admin), one per
 * connection.
 *
 * Access: a store-level API account the merchant creates in their own control panel (Settings > Store-level API
 * accounts). It gives a static access token, sent as `X-Auth-Token` on every call; it does not expire and is revoked
 * by deleting the account. Every call goes to https://api.bigcommerce.com/stores/<store_hash>/v2|v3/...
 *
 * Answers, as documented: V3 lists are `{ data, meta: { pagination } }`; V2 lists are bare arrays, and an empty V2
 * list is `204 No Content`. Errors: 401 a token BigCommerce does not know, 403 a scope the account lacks, 404, 422 a
 * request it refuses (V3 `{ status, title, errors }`, V2 `[{ status, message }]`), 429 the rate limit
 * (`X-Rate-Limit-Time-Reset-Ms`). Money is a number (V3 catalog) or a decimal as text (V2 orders), in the store's
 * default currency.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** A refusal the contract has no word for (a 404, a 422); the caller decides what it means. */
export class BigCommerceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** BizPlug waits 8 seconds for a read call: a few parallel catalog pages fit. */
const TIMEOUT_MS = 4_000;
const RECONNECT = "BigCommerce refused the saved access token; create a new store-level API account and connect again.";

/** The store's own id at BigCommerce, from what a merchant may paste: the hash alone, or the API path it is shown in. */
export function storeHash(v: string): string | null {
  const s = v.trim();
  const inPath = /\/stores\/([a-z0-9]{1,20})(?:\/|$)/i.exec(s)?.[1] ?? /^store-([a-z0-9]{1,20})\.mybigcommerce\.com$/i.exec(s.replace(/^https?:\/\//, "").replace(/\/.*$/, ""))?.[1];
  const hash = (inPath ?? s).toLowerCase();
  return /^[a-z0-9]{1,20}$/.test(hash) ? hash : null;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

/** The words of a BigCommerce error answer, either form. */
function reason(body: unknown): string {
  const first = Array.isArray(body) ? body[0] : body;
  const b = (first && typeof first === "object" ? first : {}) as { title?: unknown; message?: unknown; errors?: unknown };
  const detail = b.errors && typeof b.errors === "object" ? Object.values(b.errors as Record<string, unknown>).filter((x) => typeof x === "string")[0] : undefined;
  return String(detail ?? b.message ?? b.title ?? "refused").replace(/[\u0000-\u001f]/g, " ").slice(0, 160);
}

export class BigCommerceClient {
  private readonly base: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, hash: string, token: string, fetchImpl: FetchLike) {
    this.base = `${api}/stores/${hash}`;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /** One call. Throws AdapterError for what the contract can say, BigCommerceError for what the caller judges. */
  async call<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T | null> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: { "x-auth-token": this.token, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "BigCommerce did not answer in time.");
    }
    if (res.status === 204) return null;
    const data = await bodyOf(res);
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 403) throw new AdapterError("unauthorized", `The BigCommerce API account lacks a scope this needs (${reason(data)}); give it the scopes in the README and connect again.`);
    if (res.status === 429) {
      const ms = Number(res.headers.get("x-rate-limit-time-reset-ms"));
      throw new AdapterError("upstream_unavailable", "BigCommerce's rate limit was reached; try again shortly.", Number.isFinite(ms) && ms > 0 ? Math.min(60, Math.ceil(ms / 1000)) : 5);
    }
    if (res.status >= 500 || res.status === 0) throw new AdapterError("upstream_unavailable", `BigCommerce answered ${res.status}.`);
    if (!res.ok) throw new BigCommerceError(res.status, reason(data));
    return data as T;
  }

  /** A V3 list page: its rows and how many pages there are. */
  async page<T>(path: string): Promise<{ rows: T[]; pages: number }> {
    const r = await this.call<{ data?: T[]; meta?: { pagination?: { total_pages?: number } } }>("GET", path);
    if (!r || !Array.isArray(r.data)) throw new AdapterError("upstream_unavailable", "BigCommerce's answer was not in the documented form.");
    const pages = r.meta?.pagination?.total_pages;
    return { rows: r.data, pages: Number.isInteger(pages) ? (pages as number) : 1 };
  }
}

// ---------- The fields this adapter reads, as documented ----------

/** GET /v2/store */
export type BStore = {
  id?: string;
  name?: string;
  domain?: string;
  secure_url?: string;
  country?: string;
  country_code?: string;
  phone?: string;
  timezone?: { name?: string };
  currency?: string;
  decimal_places?: number;
  is_price_entered_with_tax?: boolean;
  default_channel_id?: number;
};

/** GET /v3/inventory/locations */
export type BLocation = {
  id: number;
  label?: string;
  enabled?: boolean;
  type_id?: string;
  time_zone?: string;
  address?: { address1?: string; address2?: string; city?: string; state?: string; zip?: string; phone?: string; country_code?: string } | null;
  operating_hours?: Partial<Record<"sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday", { open?: boolean; opening?: string; closing?: string }>> | null;
};

export type BAdjuster = { adjuster?: "relative" | "percentage" | null; adjuster_value?: number | null };
export type BModifierValue = { id: number; label?: string; is_default?: boolean; sort_order?: number; adjusters?: { price?: BAdjuster | null; purchasing_disabled?: { status?: boolean } | null } | null };
export type BModifier = { id: number; type?: string; required?: boolean; display_name?: string; sort_order?: number; option_values?: BModifierValue[] };
export type BVariant = {
  id: number;
  product_id?: number;
  sku?: string;
  price?: number | null;
  calculated_price?: number | null;
  inventory_level?: number | null;
  purchasing_disabled?: boolean;
  image_url?: string;
  option_values?: { id?: number; label?: string; option_id?: number; option_display_name?: string }[];
};
export type BImage = { url_standard?: string; is_thumbnail?: boolean; sort_order?: number };
/** GET /v3/catalog/products?include=variants,images,modifiers,bulk_pricing_rules */
export type BProduct = {
  id: number;
  name?: string;
  type?: "physical" | "digital";
  sku?: string;
  description?: string;
  price?: number;
  calculated_price?: number;
  categories?: number[];
  inventory_level?: number;
  inventory_tracking?: "none" | "product" | "variant";
  is_visible?: boolean;
  availability?: "available" | "disabled" | "preorder";
  base_variant_id?: number | null;
  sort_order?: number;
  variants?: BVariant[];
  images?: BImage[];
  modifiers?: BModifier[];
  bulk_pricing_rules?: unknown[];
};
export type BCategory = { category_id: number; name?: string; is_visible?: boolean; image_url?: string; sort_order?: number };

/** V2 order, the fields read (POST /v2/orders, GET /v2/orders/{id}). */
export type BOrder = {
  id: number;
  status_id?: number;
  status?: string;
  is_deleted?: boolean;
  total_inc_tax?: string;
  total_ex_tax?: string;
  currency_code?: string;
  default_currency_code?: string;
  external_order_id?: string;
  date_modified?: string;
};
