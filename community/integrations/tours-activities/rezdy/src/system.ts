/**
 * The client for the Rezdy API for suppliers (https://developers.rezdy.com/rezdyapi/index-supplier.html, the OpenAPI
 * document "Rezdy API for suppliers 1.0.0" embedded in that page). Each method is one question the adapter asks.
 *
 *   base         https://api.rezdy.com/v1 (staging: https://api.rezdy-staging.com/v1, a separate account and key)
 *   auth         the supplier's API key in an `apiKey` HTTP header (the docs allow a query parameter too; a header
 *                keeps it out of logged addresses)
 *   envelope     every answer has `requestStatus: { success, error?: { errorCode, errorMessage }, warning?, version }`
 *                and the payload beside it: `products`, `sessions`, `booking`, `bookings`, `company`
 *   rate limit   100 calls a minute per key; past it HTTP 406 "Too Many Requests" (Rate limiting)
 *   money        decimals in the major unit (`price: 250.0`): turned into minor units by the kit, never rounded
 *
 *   GET    /products?limit=100&offset=           the supplier's own products (Search products)
 *   GET    /companies/alias/{supplierAlias}      the company's phone and website (Get company by alias)
 *   GET    /availability?productCode=&startTimeLocal=&endTimeLocal=&limit=100&offset=   sessions (Search availability)
 *   POST   /bookings/quote                       amounts for a booking, reserves nothing (Quote booking)
 *   POST   /bookings                             a booking (Create booking)
 *   GET    /bookings?resellerReference=          finds a booking whose answer was lost (Search bookings)
 *   GET    /bookings/{orderNumber}               one booking (Get booking)
 *   DELETE /bookings/{orderNumber}               cancels it (Cancel booking); an order already cancelled answers it again
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a booking; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 9_000;
/** Rezdy's page size, also its maximum. */
const PAGE = 100;

export type PriceOption = { id?: number; label?: string; price?: unknown; seatsUsed?: number; minQuantity?: number; maxQuantity?: number; priceGroupType?: "EACH" | "TOTAL"; productCode?: string };
export type Tax = { label?: string; taxFeeType?: "TAX" | "FEE"; taxType?: string; taxPercent?: number; taxAmount?: number; priceInclusive?: boolean; compound?: boolean };
export type Product = {
  productCode: string;
  name?: string;
  shortDescription?: string;
  description?: string;
  productType?: string;
  supplierId?: number;
  supplierAlias?: string;
  supplierName?: string;
  timezone?: string;
  currency?: string;
  priceOptions?: PriceOption[];
  images?: { itemUrl?: string; largeSizeUrl?: string; mediumSizeUrl?: string }[];
  bookingMode?: "NO_DATE" | "DATE_ENQUIRY" | "INVENTORY";
  confirmMode?: "MANUAL" | "AUTOCONFIRM" | "MANUAL_THEN_AUTO" | "AUTO_THEN_MANUAL";
  confirmModeMinParticipants?: number;
  quantityRequiredMin?: number;
  quantityRequiredMax?: number;
  cancellationPolicyDays?: number;
  minimumNoticeMinutes?: number;
  durationMinutes?: number;
  locationAddress?: { addressLine?: string; addressLine2?: string; postCode?: string; city?: string; state?: string; countryCode?: string; latitude?: number; longitude?: number };
  languages?: string[];
  taxes?: Tax[];
  extras?: unknown[];
  apiBookingSupported?: boolean;
  bookingUrl?: string;
};
export type Company = { alias?: string; companyName?: string; currency?: string; timezone?: string; phone?: string; website?: string };
export type Session = { id?: number; productCode?: string; startTime?: string; endTime?: string; startTimeLocal?: string; endTimeLocal?: string; allDay?: boolean; seats?: number; seatsAvailable?: number; priceOptions?: PriceOption[] };
export type Quantity = { optionLabel?: string; optionPrice?: unknown; value?: number };
export type BookingItem = { productCode?: string; startTime?: string; startTimeLocal?: string; quantities?: Quantity[]; totalQuantity?: number; amount?: unknown; subtotal?: unknown };
export type Booking = {
  orderNumber: string;
  status: "PROCESSING" | "NEW" | "ON_HOLD" | "PENDING_SUPPLIER" | "PENDING_CUSTOMER" | "CONFIRMED" | "CANCELLED" | "ABANDONED_CART";
  items?: BookingItem[];
  totalAmount?: unknown;
  totalCurrency?: string;
  resellerReference?: string;
  dateCreated?: string;
  dateUpdated?: string;
  dateConfirmed?: string;
};
/** What a quote or a booking is made of: one item, one session (by its local start), the quantities by label. */
export type Order = {
  items: { productCode: string; startTimeLocal: string; quantities: { optionLabel: string; value: number }[] }[];
  customer?: { firstName: string; lastName?: string; email: string; phone?: string };
  comments?: string;
  resellerReference?: string;
  sendNotifications?: boolean;
};

/** Rezdy answered `success: false` (or a 4xx with its error): it did nothing. `code` is Rezdy's errorCode ("21" NOT_ENOUGH_SEATS_AVAILABLE...). */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly errorCode: string;
  constructor(answered: number, errorCode: string) {
    super("upstream_unavailable", `Rezdy refused the request (${errorCode || answered}).`);
    this.answered = answered;
    this.errorCode = errorCode;
  }
}

/** Rezdy's error codes this adapter tells apart (Error codes table in the docs). */
export const E = { AUTHENTICATION: "4", AUTHENTICATION_TIMEOUT: "5", AUTHORIZATION: "6", MIN_QUANTITY: "18", MAX_QUANTITY: "19", NOT_ENOUGH_SEATS: "21", SESSION_NOT_FOUND: "22", PRODUCT_NOT_FOUND: "23", ORDER_NOT_FOUND: "24", MIN_BOOK_AHEAD_START: "26", MIN_BOOK_AHEAD_END: "27", INVALID_PRICE_OPTION: "32", IN_PROGRESS: "34" } as const;

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Rezdy's ${what} was not in the documented form.`);

export class RezdyClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly apiKey: string;
  constructor(deps: { api: string; fetch: FetchLike }, apiKey: string) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.apiKey = apiKey;
  }

  /**
   * One call. It ends in one of three ways: the answer's body (requestStatus.success true); Rezdy said no and did
   * nothing (`unauthorized`, Refused, or its rate limit); or it is not known what it did (no answer in time, a 5xx,
   * an answer that is not JSON): `upstream_unavailable`.
   */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { apikey: this.apiKey, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Rezdy did not answer in time.");
    }
    // Rezdy's rate limit answers 406 "Too Many Requests" (429 read the same, in case).
    if (res.status === 406 || res.status === 429) throw new AdapterError("upstream_unavailable", "Rezdy's rate limit was reached (100 calls a minute).", Math.min(Number(res.headers.get("retry-after")) || 60, 600));
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }
    const rs = record(parsed) && record(parsed.requestStatus) ? parsed.requestStatus : null;
    const errorCode = rs && record(rs.error) && str(rs.error.errorCode) ? rs.error.errorCode : "";
    if (res.status === 401 || res.status === 403 || errorCode === E.AUTHENTICATION || errorCode === E.AUTHENTICATION_TIMEOUT || errorCode === E.AUTHORIZATION) throw new AdapterError("unauthorized", "Rezdy refused the saved API key; make a new one in Rezdy (Integrations, Rezdy API) and connect again.");
    if (res.status >= 500) throw new AdapterError("upstream_unavailable", `Rezdy answered ${res.status}.`);
    if (!rs) throw new AdapterError("upstream_unavailable", "Rezdy's answer was not in its documented form.");
    if (rs.success !== true || (res.status >= 400 && res.status < 500)) {
      // OTHER_OPERATION_IN_PROGRESS: not known what it did yet.
      if (errorCode === E.IN_PROGRESS) throw new AdapterError("upstream_unavailable", "Rezdy is busy with this order; try again shortly.", 5);
      throw new Refused(res.status, errorCode);
    }
    return parsed as Record<string, unknown>;
  }

  /** The supplier's own products, up to `max`, read a page of 100 at a time. */
  async products(max = 300): Promise<Product[]> {
    const out: Product[] = [];
    for (let offset = 0; offset < max; offset += PAGE) {
      const r = await this.call("GET", `/products?${new URLSearchParams({ limit: String(PAGE), offset: String(offset) })}`);
      if (!Array.isArray(r.products)) throw broken("list of products");
      const page = r.products.filter((p): p is Product => record(p) && str(p.productCode));
      out.push(...page);
      if (r.products.length < PAGE) break;
    }
    return out;
  }

  /** The supplier's company profile (phone, website), by the alias its products carry. */
  async company(alias: string): Promise<Company | null> {
    try {
      const r = await this.call("GET", `/companies/alias/${encodeURIComponent(alias)}`);
      return record(r.company) ? (r.company as Company) : null;
    } catch (e) {
      if (e instanceof Refused) return null;
      throw e;
    }
  }

  /** Every session of a product from one local date to another, both whole days included. */
  async sessions(productCode: string, from: string, to: string, max = 500): Promise<Session[]> {
    const out: Session[] = [];
    for (let offset = 0; offset < max; offset += PAGE) {
      const q = new URLSearchParams({ productCode, startTimeLocal: `${from} 00:00:00`, endTimeLocal: `${to} 23:59:59`, limit: String(PAGE), offset: String(offset) });
      const r = await this.call("GET", `/availability?${q}`);
      if (!Array.isArray(r.sessions)) throw broken("list of sessions");
      out.push(...r.sessions.filter((s): s is Session => record(s)));
      if (r.sessions.length < PAGE) break;
    }
    return out;
  }

  /** Rezdy's own amounts for an order. Reserves nothing. Refused with Rezdy's code when its rules say no. */
  async quote(order: Order): Promise<Booking> {
    const r = await this.call("POST", "/bookings/quote", order);
    if (!record(r.booking)) throw broken("quote");
    return r.booking as Booking;
  }

  async book(order: Order): Promise<Booking> {
    return bookingOf((await this.call("POST", "/bookings", order)).booking);
  }

  /** The booking made with this reference, if one was. */
  async findByRef(ref: string): Promise<Booking | null> {
    const r = await this.call("GET", `/bookings?${new URLSearchParams({ resellerReference: ref, limit: "10" })}`);
    if (!Array.isArray(r.bookings)) throw broken("list of bookings");
    const found = r.bookings.find((b) => record(b) && b.resellerReference === ref);
    return found ? bookingOf(found) : null;
  }

  /** One booking; null when Rezdy knows no such order (ORDER_NOT_FOUND). */
  async booking(orderNumber: string): Promise<Booking | null> {
    try {
      return bookingOf((await this.call("GET", `/bookings/${encodeURIComponent(orderNumber)}`)).booking);
    } catch (e) {
      if (e instanceof Refused && (e.errorCode === E.ORDER_NOT_FOUND || e.answered === 404)) return null;
      throw e;
    }
  }

  /** Cancels; Rezdy notifies the customer (sendNotifications defaults to true). An order already cancelled answers it again. */
  async cancel(orderNumber: string): Promise<Booking> {
    return bookingOf((await this.call("DELETE", `/bookings/${encodeURIComponent(orderNumber)}`)).booking);
  }
}

const STATUSES = ["PROCESSING", "NEW", "ON_HOLD", "PENDING_SUPPLIER", "PENDING_CUSTOMER", "CONFIRMED", "CANCELLED", "ABANDONED_CART"];
/** A booking as documented: an order number that is safe in an address and a known status. */
function bookingOf(r: unknown): Booking {
  if (!record(r) || !str(r.orderNumber) || !/^[A-Za-z0-9._-]{1,40}$/.test(r.orderNumber) || !STATUSES.includes(r.status as string)) throw broken("booking");
  return r as Booking;
}
