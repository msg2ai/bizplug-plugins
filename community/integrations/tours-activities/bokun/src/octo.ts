/**
 * An OCTO API client (https://docs.octo.travel), one per connection, as Bókun serves OCTO
 * (https://api.bokun.io/octo/v1; the Bókun OCTO API guide on https://bokun.dev).
 *
 * Access is the supplier's own OCTO token, sent as `Authorization: Bearer` (OCTO Authentication). Bókun lets a token
 * be scoped to one vendor by adding `/<vendorId>`, which also lifts its 100-item limit on lists: the token is sent
 * as the business gave it. Capabilities are asked for with `Octo-Capabilities` (pricing: prices in integer minor
 * units with `currencyPrecision`; content: titles, descriptions, media, locations, durations).
 *
 * Errors are `{ "error": "<CODE>", "errorMessage": "...", <the field it names> }` (OCTO Errors). The documented status
 * for them is 400 and an invalid token gets 403 (Authentication), so the client goes by `error`, not by the status.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An OCTO refusal the contract has no word for; the caller decides (an `INVALID_AVAILABILITY_ID` means sold out at booking). */
export class OctoError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`OCTO answered ${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read and 20 for a booking: two calls fit in a read, with time to spare. */
const TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 7_000;
const RECONNECT = "Bókun refused the saved OCTO token; make a new one in Bókun (Settings, Connectivity, API keys) and connect again.";
export const CAPABILITIES = "octo/pricing,octo/content";

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export class OctoClient {
  private readonly api: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly env: string | undefined;

  /** `env`: Ventrata's `Octo-Env` (`test`), for its free test supplier; Bókun reads no such header. */
  constructor(api: string, token: string, fetchImpl: FetchLike, env?: string) {
    this.api = api;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.env = env;
  }

  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
          "octo-capabilities": CAPABILITIES,
          ...(this.env ? { "octo-env": this.env } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "POST" && path.startsWith("/bookings") ? WRITE_TIMEOUT_MS : TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Bókun did not answer in time.");
    }
    if (res.ok) return (await bodyOf(res)) as T;
    const err = (await bodyOf(res)) as { error?: unknown } | null;
    const code = typeof err?.error === "string" ? err.error : "";
    if (res.status === 401 || res.status === 403 || code === "UNAUTHORIZED" || code === "FORBIDDEN") throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Bókun's rate limit was reached; try again shortly.", Number(res.headers.get("retry-after")) || 30);
    if (res.status >= 500 || res.status < 400 || code === "INTERNAL_SERVER_ERROR") throw new AdapterError("upstream_unavailable", `Bókun answered ${res.status}.`);
    throw new OctoError(res.status, code || "BAD_REQUEST");
  }

  supplier = () => this.call<OctoSupplier>("GET", "/supplier");
  products = () => this.call<OctoProduct[]>("GET", "/products");
  /** POST /availability: start times (or days) of one option, with prices for `units` when given (pricing capability). */
  availability = (q: { productId: string; optionId: string; localDateStart: string; localDateEnd: string; units?: { id: string; quantity: number }[]; currency?: string }) =>
    this.call<OctoAvailability[]>("POST", "/availability", q);
  /** POST /bookings: a hold (`ON_HOLD`). `uuid` is the caller's: OCTO's idempotency key. */
  reserve = (b: Record<string, unknown>) => this.call<OctoBooking>("POST", "/bookings", b);
  confirm = (uuid: string, b: Record<string, unknown>) => this.call<OctoBooking>("POST", `/bookings/${encodeURIComponent(uuid)}/confirm`, b);
  /** GET /bookings/{uuid}; null when OCTO knows no such booking (INVALID_BOOKING_UUID). */
  booking = async (uuid: string): Promise<OctoBooking | null> => {
    try {
      return await this.call<OctoBooking>("GET", `/bookings/${encodeURIComponent(uuid)}`);
    } catch (e) {
      if (e instanceof OctoError && (e.code === "INVALID_BOOKING_UUID" || e.status === 404)) return null;
      throw e;
    }
  };
  cancel = (uuid: string, reason: string) => this.call<OctoBooking>("POST", `/bookings/${encodeURIComponent(uuid)}/cancel`, { reason });
}

// The fields this adapter reads, as OCTO documents them (core, pricing and content capabilities).
export type OctoPricing = { original?: number; retail: number; net?: number | null; currency: string; currencyPrecision: number; includedTaxes?: { name?: string; retail?: number; net?: number | null }[]; unitId?: string };
export type OctoSupplier = { id: string; name: string; endpoint?: string; contact?: { website?: string | null; email?: string | null; telephone?: string | null; address?: string | null } };
export type OctoUnit = {
  id: string;
  internalName?: string;
  title?: string;
  type?: string;
  restrictions?: { minAge?: number | null; maxAge?: number | null; minQuantity?: number | null; maxQuantity?: number | null };
  pricingFrom?: OctoPricing[];
};
export type OctoOption = {
  id: string;
  default?: boolean;
  internalName?: string;
  title?: string;
  availabilityLocalStartTimes?: string[];
  cancellationCutoff?: string;
  cancellationCutoffAmount?: number;
  cancellationCutoffUnit?: "hour" | "minute" | "day";
  restrictions?: { minUnits?: number | null; maxUnits?: number | null };
  units?: OctoUnit[];
};
export type OctoLocation = { title?: string | null; types?: string[]; place?: { latitude?: number; longitude?: number; postalAddress?: { streetAddress?: string | null; addressLocality?: string | null; postalCode?: string | null; addressCountry?: string | null } | null } | null };
export type OctoProduct = {
  id: string;
  internalName?: string;
  title?: string;
  shortDescription?: string | null;
  description?: string | null;
  timeZone?: string;
  instantConfirmation?: boolean;
  availabilityType?: "START_TIME" | "OPENING_HOURS";
  defaultCurrency?: string;
  pricingPer?: "UNIT" | "BOOKING";
  durationMinutesFrom?: number | null;
  media?: { src?: string; type?: string; rel?: string }[];
  locations?: OctoLocation[];
  options?: OctoOption[];
};
export type OctoAvailability = {
  id: string;
  localDateTimeStart: string;
  localDateTimeEnd?: string;
  utcCutoffAt?: string;
  allDay?: boolean;
  available: boolean;
  status: "AVAILABLE" | "FREESALE" | "SOLD_OUT" | "LIMITED" | "CLOSED";
  vacancies?: number | null;
  capacity?: number | null;
  maxUnits?: number | null;
  unitPricing?: OctoPricing[];
  pricing?: OctoPricing;
};
export type OctoBooking = {
  id?: string;
  uuid: string;
  status: "ON_HOLD" | "CONFIRMED" | "EXPIRED" | "CANCELLED" | "REDEEMED" | "PENDING" | "REJECTED";
  resellerReference?: string | null;
  supplierReference?: string | null;
  productId?: string;
  optionId?: string;
  availabilityId?: string;
  availability?: { id?: string; localDateTimeStart?: string } | null;
  cancellable?: boolean;
  cancellation?: { refund?: "FULL" | "PARTIAL" | "NONE"; reason?: string | null; utcCancelledAt?: string } | null;
  unitItems?: { uuid?: string; unitId?: string }[];
  utcExpiresAt?: string | null;
  utcConfirmedAt?: string | null;
  utcUpdatedAt?: string | null;
  pricing?: OctoPricing;
};
