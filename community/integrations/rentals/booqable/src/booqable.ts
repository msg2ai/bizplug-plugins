/**
 * Booqable API v4 client (https://developers.booqable.com, index https://developers.booqable.com/llms.txt), one per
 * connection.
 *
 * - Base: `https://{company_slug}.booqable.com/api/4/` (Introduction: Endpoint).
 * - Auth: an Access Token the company's employee makes in Booqable (`/employees/current`), sent as
 *   `Authorization: Bearer` (Authentication). It does not expire by itself; a refused token ends the connection.
 * - Answers are JSON:API (`data`, `attributes`, `relationships`, `included`): read here as flat `{ id, ...attributes }`.
 * - Lists page with `page[number]` and `page[size]`; filters are `filter[field]` or `filter[field][op]`.
 * - Money is a whole number of cents in fields ending `_in_cents`.
 * - Rental times (`starts_at`, `stops_at`, `from`, `till`) are the company's **local wall-clock time written with a
 *   `Z`** (Orders: Rental Period and Time Zones): `2026-07-01T10:00:00Z` is 10:00 where the company is. Only record
 *   stamps (`created_at`, `updated_at`) are real UTC. `wall()` and `instant()` (rental.ts) convert.
 *
 * The API calls itself "still in Beta" (Introduction): field names are the documented ones, December 2026.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An answer Booqable refused (4xx other than 401/403/429) that rental/1 has no word for; the caller decides. */
export class BooqableError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`Booqable answered ${status}`);
    this.status = status;
    this.body = body;
  }
  /** The JSON:API error codes in the answer (`items_not_available` ...). */
  get codes(): string[] {
    const errors = (this.body as { errors?: { code?: unknown }[] } | null)?.errors;
    return Array.isArray(errors) ? errors.map((e) => String(e?.code ?? "")) : [];
  }
}

/** BizPlug waits 8 seconds for a read call: two of these fit, with time to spare. */
const TIMEOUT_MS = 3_500;
const PAGE = 100;
const MAX_PAGES = 10;
const RECONNECT = "Booqable refused the saved access token; make a new one in Booqable and connect again.";

type Resource = { id: string; type?: string; attributes?: Record<string, unknown> };
/** A JSON:API resource as `{ id, ...attributes }`. */
const flat = <T>(r: Resource): T => ({ id: r.id, ...(r.attributes ?? {}) }) as T;

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

function dataOf(body: unknown): Resource[] | Resource {
  const d = (body as { data?: unknown } | null)?.data;
  if (Array.isArray(d) && d.every((x) => x && typeof x === "object" && typeof (x as Resource).id === "string")) return d as Resource[];
  if (d && typeof d === "object" && typeof (d as Resource).id === "string") return d as Resource;
  throw new AdapterError("upstream_unavailable", "Booqable's answer was not in the documented form.");
}

const list = <T>(body: unknown): T[] => {
  const d = dataOf(body);
  if (!Array.isArray(d)) throw new AdapterError("upstream_unavailable", "Booqable's list was not in the documented form.");
  return d.map((r) => flat<T>(r));
};
const one = <T>(body: unknown): T => {
  const d = dataOf(body);
  if (Array.isArray(d)) throw new AdapterError("upstream_unavailable", "Booqable's answer was not in the documented form.");
  return flat<T>(d);
};

export class BooqableClient {
  private readonly root: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(root: string, token: string, fetchImpl: FetchLike) {
    this.root = root;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /** One API call. Throws BooqableError for a refusal the caller must judge, AdapterError for anything rental/1 can say. */
  async call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.root}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Booqable did not answer in time.");
    }
    if (res.ok) return bodyOf(res);
    const err = await bodyOf(res);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Booqable's rate limit was reached; try again shortly.", 30);
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Booqable answered ${res.status}.`);
    throw new BooqableError(res.status, err);
  }

  /** Every row of a list, up to 1,000 (10 pages of 100). */
  async all<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const rows = list<T>(await this.call("GET", `${path}?${new URLSearchParams({ ...query, "page[number]": String(page), "page[size]": String(PAGE) })}`));
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out;
  }

  private create = async <T>(type: string, attributes: Record<string, unknown>): Promise<T> => one<T>(await this.call("POST", `/${type}`, { data: { type, attributes } }));

  company = async () => one<BqCompany>(await this.call("GET", "/companies/current"));
  settings = async () => one<BqSettings>(await this.call("GET", "/settings/current"));
  locations = () => this.all<BqLocation>("/locations");
  products = () => this.all<BqProduct>("/products");

  /** How many of each item can be booked for exactly [from, till) at a location (Inventory availabilities). */
  inventory = async (itemIds: string[], from: string, till: string, locationId: string) =>
    list<BqInventory>(await this.call("GET", `/inventory_availabilities?${new URLSearchParams({ "filter[item_id]": itemIds.join(","), "filter[from]": from, "filter[till]": till, "filter[location_id]": locationId })}`));

  /** Booqable's own price for each item over [from, till) (Item prices). */
  prices = async (itemIds: string[], from: string, till: string) => {
    const q = new URLSearchParams({ "filter[from]": from, "filter[till]": till });
    for (const id of itemIds) q.append("filter[item_id][]", id);
    return list<BqItemPrice>(await this.call("GET", `/item_prices?${q}`));
  };

  customersByEmail = (email: string) => this.all<BqCustomer>("/customers", { "filter[email]": email });
  createCustomer = (a: Record<string, unknown>) => this.create<BqCustomer>("customers", a);

  ordersTagged = (tag: string) => this.all<BqOrder>("/orders", { "filter[tag_list]": tag });
  order = async (id: string) => one<BqOrder>(await this.call("GET", `/orders/${encodeURIComponent(id)}`));
  createOrder = (a: Record<string, unknown>) => this.create<BqOrder>("orders", a);
  /** Books products onto an order (Order fulfillments): the only way that allocates inventory. */
  fulfil = (orderId: string, actions: Record<string, unknown>[]) => this.create<{ id: string }>("order_fulfillments", { order_id: orderId, confirm_shortage: false, actions });
  transition = (orderId: string, from: string, to: string) => this.create<{ id: string }>("order_status_transitions", { order_id: orderId, transition_from: from, transition_to: to, confirm_shortage: false, revert: null });
  note = (orderId: string, body: string) => this.create<{ id: string }>("notes", { owner_id: orderId, owner_type: "orders", body });
}

// The fields this adapter reads, as documented.
export type BqCompany = { id: string; name?: string; slug?: string; currency?: string; default_timezone?: string; country_code?: string; phone?: string; website?: string };
export type BqSettings = { id: string; currency?: { name?: string; precision?: number }; defaults?: { timezone?: string }; pricing?: { enabled?: boolean; tax_strategy?: "inclusive" | "exclusive" | string }; orders?: { use_times?: boolean } };
export type BqLocation = { id: string; name?: string; archived?: boolean; location_type?: "rental" | "internal"; pickup_enabled?: boolean; address_line_1?: string | null; address_line_2?: string | null; city?: string | null; zipcode?: string | null; country?: string | null; code?: string | null };
export type BqProduct = {
  id: string;
  name?: string;
  group_name?: string;
  description?: string | null;
  excerpt?: string | null;
  archived?: boolean;
  show_in_store?: boolean;
  product_type?: "rental" | "sales_item" | "consumable" | "service";
  tracking_type?: "none" | "bulk" | "trackable";
  price_type?: "structure" | "private_structure" | "fixed" | "simple" | "none";
  price_period?: "minute" | "hour" | "day" | "week" | "month";
  base_price_in_cents?: number | null;
  deposit_in_cents?: number | null;
  photo_url?: string | null;
  tag_list?: string[];
  product_group_id?: string;
};
export type BqInventory = { id: string; item_id?: string; available?: number; plannable?: number };
export type BqItemPrice = { id: string; item_id?: string; price_each_in_cents?: number | null; charge_label?: string | null; charge_length?: number | null };
export type BqCustomer = { id: string; name?: string; email?: string | null };
export type BqOrder = { id: string; number?: number | null; status?: string; item_count?: number; starts_at?: string | null; stops_at?: string | null; tag_list?: string[]; customer_id?: string | null; start_location_id?: string | null; stop_location_id?: string | null; updated_at?: string; grand_total_with_tax_in_cents?: number };
