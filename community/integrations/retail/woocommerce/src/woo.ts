/**
 * WooCommerce REST API v3 client (https://woocommerce.github.io/woocommerce-rest-api-docs/), one per connection.
 *
 * Access is a REST API key the store's admin makes in WordPress (WooCommerce > Settings > Advanced > REST API), Read/
 * Write: a consumer key (ck_...) and secret (cs_...). Over HTTPS the docs say to send them as HTTP Basic auth; where a
 * server drops the Authorization header (some hosts do), as the `consumer_key` and `consumer_secret` query string
 * instead, also over HTTPS only. Connecting finds out which one the store takes.
 *
 * Every call is <store>/wp-json/wc/v3/<path>. Lists are paged (`per_page` at most 100, `page` from 1) and say how many
 * pages there are in the X-WP-TotalPages header. An error is `{ code, message, data: { status } }`.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An answer WooCommerce refused that the contract has no word for (a 400, a 404); the caller decides. */
export class WooError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read call: a few of these fit, side by side. */
const TIMEOUT_MS = 4_000;
const RECONNECT = "WooCommerce refused the saved API key (revoked, or without Read/Write permission); make a new one in WooCommerce and connect again.";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

export type WooAuth = { key: string; secret: string; inQuery: boolean };

export class WooClient {
  private readonly store: string;
  private readonly auth: WooAuth;
  private readonly fetchImpl: FetchLike;

  constructor(store: string, auth: WooAuth, fetchImpl: FetchLike) {
    this.store = store;
    this.auth = auth;
    this.fetchImpl = fetchImpl;
  }

  /** One call. Throws AdapterError for anything the contract can say, WooError for what the caller judges. */
  async call<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, query: Record<string, string> = {}, body?: unknown): Promise<{ body: T; pages: number }> {
    const q = new URLSearchParams(query);
    if (this.auth.inQuery) {
      q.set("consumer_key", this.auth.key);
      q.set("consumer_secret", this.auth.secret);
    }
    const qs = q.toString();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.store}/wp-json/wc/v3${path}${qs ? `?${qs}` : ""}`, {
        method,
        headers: {
          accept: "application/json",
          ...(this.auth.inQuery ? {} : { authorization: `Basic ${Buffer.from(`${this.auth.key}:${this.auth.secret}`).toString("base64")}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // A key is never sent on to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "The WooCommerce store did not answer in time.");
    }
    const answer = await bodyOf(res);
    if (res.ok) {
      const pages = Number(res.headers.get("x-wp-totalpages"));
      return { body: answer as T, pages: Number.isInteger(pages) && pages > 0 ? pages : 1 };
    }
    const err = (answer && typeof answer === "object" ? answer : {}) as { code?: unknown; message?: unknown };
    const code = typeof err.code === "string" ? err.code : "";
    const message = typeof err.message === "string" ? err.message.replace(/<[^>]*>/g, "").slice(0, 200) : `WooCommerce answered ${res.status}.`;
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "The store's rate limit was reached; try again shortly.", 30);
    if (res.status >= 300 && res.status < 400) throw new AdapterError("upstream_unavailable", "The store's address redirects elsewhere; connect it again with its final address.");
    if (res.status >= 500) throw new AdapterError("upstream_unavailable", `The WooCommerce store answered ${res.status}.`);
    throw new WooError(res.status, code, message);
  }

  get = async <T>(path: string, query: Record<string, string> = {}) => (await this.call<T>("GET", path, query)).body;

  /** WordPress's own index, <store>/wp-json/ (no key): the site's name and time zone. */
  async site(): Promise<{ name?: string; timezone_string?: string; gmt_offset?: number | string; url?: string } | null> {
    try {
      const res = await this.fetchImpl(`${this.store}/wp-json/`, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
      const body = res.ok ? await bodyOf(res) : null;
      return body && typeof body === "object" ? (body as never) : null;
    } catch {
      return null;
    }
  }
}

// The fields this adapter reads, as documented.
export type WSetting = { id: string; value?: unknown };
export type WAttribute = { id?: number; name?: string; option?: string };
export type WProduct = {
  id: number;
  name?: string;
  type?: "simple" | "variable" | "grouped" | "external" | string;
  status?: string;
  catalog_visibility?: "visible" | "catalog" | "search" | "hidden";
  description?: string;
  short_description?: string;
  sku?: string;
  /** The current price as text ("19.99"), the sale price while on sale; "" when none. */
  price?: string;
  purchasable?: boolean;
  tax_status?: "taxable" | "shipping" | "none";
  tax_class?: string;
  manage_stock?: boolean;
  stock_quantity?: number | null;
  stock_status?: "instock" | "outofstock" | "onbackorder";
  backorders?: "no" | "notify" | "yes";
  categories?: { id: number; name?: string; slug?: string }[];
  images?: { id?: number; src?: string }[];
  variations?: number[];
};
export type WVariation = Omit<WProduct, "manage_stock" | "type" | "categories" | "images" | "variations"> & {
  /** "parent": the product's own stock counts for it. */
  manage_stock?: boolean | "parent";
  attributes?: WAttribute[];
  image?: { src?: string } | null;
};
export type WCategory = { id: number; name?: string; image?: { src?: string } | null };
export type WOrder = {
  id: number;
  status?: string;
  currency?: string;
  total?: string;
  date_created_gmt?: string;
  date_modified_gmt?: string;
  billing?: { email?: string };
  meta_data?: { key?: string; value?: unknown }[];
};
