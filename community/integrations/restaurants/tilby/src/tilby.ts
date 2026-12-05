/**
 * Tilby API v2 client (https://developer.tilby.com/reference), one per connection.
 *
 * Access is a static Bearer token bound to one shop (Authentication guide): the shop's owner gives it, nothing renews
 * it, so a refused token ends the connection. Every list endpoint answers a plain array, or with `pagination=true`
 * an object `{ results, page, pages, per_page }`, pages counted from 0 (Use of Query Strings guide); both are read.
 * Field names and types are the documented ones (the OpenAPI blocks of each reference page); where the docs disagree
 * with themselves (a shift's start_time is "12:00:00" in the schema and 68400 in the example) both forms are read.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An answer Tilby refused (4xx other than 401/403/429) that the contracts have no word for; the caller decides. */
export class TilbyError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`Tilby answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** BizPlug waits 8 seconds for a read call: two of these fit, with time to spare. */
const TIMEOUT_MS = 3_500;
const PAGE = 100;
const MAX_PAGES = 10;
const RECONNECT = "Tilby refused the saved token; ask the shop's owner for a new one and connect again.";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

/** A list answer, paginated or not. */
function listOf<T>(r: unknown): { rows: T[]; pages: number } {
  if (Array.isArray(r)) return { rows: r as T[], pages: 1 };
  const o = r as { results?: unknown; pages?: unknown } | null;
  if (o && Array.isArray(o.results)) return { rows: o.results as T[], pages: typeof o.pages === "number" ? o.pages : 1 };
  throw new AdapterError("upstream_unavailable", "Tilby's list was not in the documented form.");
}

export class TilbyClient {
  private readonly api: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, token: string, fetchImpl: FetchLike) {
    this.api = api;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /** One API call. Throws TilbyError for a refusal the caller must judge, AdapterError for anything the contracts can say. */
  async call<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Tilby did not answer in time.");
    }
    if (res.ok) return (await bodyOf(res)) as T;
    const err = await bodyOf(res);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Tilby's rate limit was reached; try again shortly.", 30);
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Tilby answered ${res.status}.`);
    throw new TilbyError(res.status, err);
  }

  /** Every row of a list endpoint, up to 1,000 (10 pages of 100). */
  async all<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ ...query, pagination: "true", per_page: String(PAGE), page: String(page) });
      const { rows, pages } = listOf<T>(await this.call("GET", `${path}?${q}`));
      out.push(...rows);
      if (rows.length < PAGE || page + 1 >= pages) break;
    }
    return out;
  }

  /** The token's session: its user and its one shop (GET /sessions/me). */
  async session(): Promise<TilbySession> {
    const s = await this.call<TilbySession>("GET", "/sessions/me");
    if (!s || typeof s !== "object" || !s.shop || typeof s.shop.id !== "number" || typeof s.id !== "number") throw new AdapterError("upstream_unavailable", "Tilby's session was not in the documented form.");
    return s;
  }

  items = () => this.all<TilbyItem>("/items", { on_sale: "true" });
  categories = () => this.all<TilbyCategory>("/categories");
  departments = () => this.all<TilbyDepartment>("/departments");

  /** POST /sales: a new sale (here an open take-away order). */
  createSale = (sale: Record<string, unknown>) => this.call<TilbySale>("POST", "/sales", sale);
  sale = (id: number) => this.call<TilbySale>("GET", `/sales/${id}`);
  /** The sales an integration marked with `external_id` (a filter on any schema field, Use of Query Strings). */
  salesByExternalId = async (externalId: string) => listOf<TilbySale>(await this.call("GET", `/sales?${new URLSearchParams({ external_id: externalId, pagination: "false" })}`)).rows;
  deleteSale = (id: number) => this.call<unknown>("DELETE", `/sales/${id}`);

  shifts = () => this.all<TilbyShift>("/booking_shifts");
  /** Bookings for a time span (booked_for_since / booked_for_max, Use of Query Strings). */
  bookings = (since: string, max: string) => this.all<TilbyBooking>("/bookings", { booked_for_since: since, booked_for_max: max });
  bookingsByExternalId = async (externalId: string) => listOf<TilbyBooking>(await this.call("GET", `/bookings?${new URLSearchParams({ external_id: externalId, pagination: "false" })}`)).rows;
  booking = (id: number) => this.call<TilbyBooking>("GET", `/bookings/${id}`);
  /** POST /tilby_bookings: create (or update) a booking by `external_id`; the customer is found or made by its `uuid`. */
  upsertBooking = (b: Record<string, unknown>) => this.call<TilbyBooking>("POST", "/tilby_bookings", b);
  putBooking = (id: number, b: Record<string, unknown>) => this.call<TilbyBooking>("PUT", `/bookings/${id}`, b);
}

// The fields this adapter reads, as documented.
export type TilbySession = { id: number; username?: string; first_name?: string; last_name?: string; shop: { id: number; name?: string; uuid?: string } };
export type TilbyVariationValue = { id?: number; value?: string; price_difference?: number | null; price_difference_type?: "value" | "perc" | null; default_value?: boolean; deleted_at?: string | null; index?: number };
export type TilbyVariation = { id?: number; name?: string; required?: boolean; min_quantity?: number | null; max_quantity?: number | null; deleted_at?: string | null; index?: number; variation_values?: TilbyVariationValue[] };
export type TilbyItem = {
  id: number;
  name?: string;
  description?: string | null;
  category_id?: number | null;
  on_sale?: boolean;
  deleted_at?: string | null;
  request_weighing?: boolean;
  images?: { image_url?: string; deleted_at?: string | null }[];
  thumbnail?: string | null;
  allergens?: { id?: number; name?: string }[];
  variations?: TilbyVariation[];
  vat_perc?: number | null;
  index?: number | null;
  sku?: string | null;
  [price: `price${number}`]: number | null | undefined;
  [department: `department${string}_id`]: number | null | undefined;
  department_id?: number | null;
};
export type TilbyCategory = { id: number; name?: string; display?: boolean; deleted_at?: string | null; image_url?: string | null; index?: number | null; variations?: TilbyVariation[] };
export type TilbyDepartment = { id: number; name?: string; vat_id?: number; vat?: { id?: number; value?: number } | null };
export type TilbySale = { id: number; uuid?: string; status?: "open" | "closed" | "stored"; deleted_at?: string | null; external_id?: string | null; final_amount?: number; updated_at?: string; lastupdate_at?: string; order_type?: string };
export type TilbyShift = { id: number; name?: string; start_period?: string | null; end_period?: string | null; start_time?: string | number | null; end_time?: string | number | null; weekdays_period?: string[] | null; default_duration?: number | null; online_seats_limit?: number | null; instore_seats_limit?: number | null };
export type TilbyBooking = { id: number; booked_for?: string; duration?: number; people?: number | string; status?: string; shift_id?: number | null; external_id?: string | null; deleted_at?: string | null; customer_id?: number | null; updated_at?: string };
