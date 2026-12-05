/**
 * Boulevard's GraphQL APIs, version 2026-06 (https://developers.joinblvd.com/2026-06/), one client per connection.
 *
 * Access (Client API Authentication; Client Credentials M2M): the business installs a Boulevard app (a "Custom App",
 * Enterprise tier) and gives its business id with that app's OAuth client id and secret. The adapter mints access
 * tokens with the client credentials grant at `<host>/oauth2/token`: one for the Client API (booking: the cart flow)
 * and one for the Admin API (an appointment's state, cancelling and moving it), each bound to its API by `resource`
 * and valid 24 hours, without a refresh token. They are kept in memory until shortly before they run out.
 *
 *   Client API  <host>/api/2026-06/client   business, cart menu, cartBookableDates, cartBookableTimes,
 *                                           cartBookableStaffVariants, createCart, addCartSelectedBookableItem,
 *                                           reserveCartBookableItems, cartClearReservedTime, checkoutCart
 *   Admin API   <host>/api/2026-06/admin    appointment, node(Cart), cancelAppointment,
 *                                           appointmentRescheduleAvailableTimes, appointmentReschedule
 *
 * Field and argument names are the ones in the 2026-06 schemas the developer portal publishes (its API reference).
 * Errors: GraphQL `errors`, where an error a client is meant to handle has `__typename: "BlvdError"` and a `code`
 * (Querying available dates and times: "Handle real-world errors"); a throttled call answers HTTP 429.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

export const VERSION = "2026-06";

/** A refusal Boulevard gave in its own words (`BlvdError` code, or a GraphQL error with no code): the caller judges. */
export class BlvdError extends Error {
  /** Boulevard's machine-readable code (CART_TIME_NOT_AVAILABLE), or "GRAPHQL" for an error without one. Never its message: it may repeat what a customer typed. */
  readonly code: string;
  constructor(code: string) {
    super(`Boulevard refused the request (${code})`);
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read and 20 for an appointment. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 5_000;
/** A token is minted again this long before Boulevard says it runs out. */
const EARLY_MS = 5 * 60_000;
const RECONNECT = "Boulevard refused the app's credentials, or the app is no longer installed on this business; connect again.";

export type Credentials = { businessId: string; clientId: string; clientSecret: string };
type Token = { value: string; until: number };

/** Tokens per business and API: one map per adapter, shared by its clients. */
export type Tokens = Map<string, Token>;
const MAX_TOKENS = 5_000;

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export class BoulevardClient {
  private readonly host: string;
  private readonly creds: Credentials;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly tokens: Tokens;

  constructor(host: string, creds: Credentials, fetchImpl: FetchLike, now: () => number = Date.now, tokens: Tokens = new Map()) {
    this.host = host;
    this.creds = { businessId: creds.businessId, clientId: creds.clientId, clientSecret: creds.clientSecret };
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.tokens = tokens;
  }

  private resource(api: "client" | "admin") {
    return `${this.host}/api/${VERSION}/${api}`;
  }

  /**
   * POST /oauth2/token, `grant_type: client_credentials` with `client_id`, the Base64 `client_secret`, `business_id`
   * and `resource` (the API's URL). 401 `invalid_client`: wrong id or secret; 400 `invalid_grant`: the app is not
   * installed on the business; 400 `invalid_request`: an unknown business id.
   */
  async token(api: "client" | "admin", fresh = false): Promise<string> {
    const key = `${this.host} ${this.creds.clientId} ${this.creds.businessId} ${api}`;
    const hit = this.tokens.get(key);
    if (!fresh && hit && hit.until > this.now()) return hit.value;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.host}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ grant_type: "client_credentials", client_id: this.creds.clientId, client_secret: this.creds.clientSecret, business_id: this.creds.businessId, resource: this.resource(api) }),
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Boulevard's token endpoint did not answer in time.");
    }
    const answer = await bodyOf(res);
    if (res.status === 401 || (res.status === 400 && record(answer) && (answer.error === "invalid_grant" || answer.error === "invalid_request" || answer.error === "invalid_client"))) {
      this.tokens.delete(key);
      throw new AdapterError("unauthorized", RECONNECT);
    }
    if (!res.ok || !record(answer) || typeof answer.access_token !== "string") {
      if (res.status === 429) throw new AdapterError("upstream_unavailable", "Boulevard's rate limit was reached; try again shortly.", 5);
      throw new AdapterError("upstream_unavailable", `Boulevard's token endpoint answered ${res.status}${record(answer) && typeof answer.error === "string" ? ` (${answer.error.slice(0, 40)})` : ""}.`);
    }
    const seconds = typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 900;
    if (this.tokens.size >= MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!);
    this.tokens.set(key, { value: answer.access_token, until: this.now() + Math.max(seconds * 1000 - EARLY_MS, 30_000) });
    return answer.access_token;
  }

  /** One GraphQL operation. Throws BlvdError for an error Boulevard named, AdapterError for anything the contract can say. */
  async graphql<T>(api: "client" | "admin", query: string, variables: Record<string, unknown>, write = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(api, attempt > 0);
      let res: Response;
      try {
        res = await this.fetchImpl(this.resource(api), {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Boulevard did not answer in time.");
      }
      // An expired or revoked token: minted once again, then the connection must be made again.
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
      if (res.status === 429) {
        const after = Number(res.headers.get("retry-after"));
        throw new AdapterError("upstream_unavailable", "Boulevard's rate limit was reached; try again shortly.", Number.isFinite(after) && after > 0 ? Math.ceil(after) : 5);
      }
      const answer = await bodyOf(res);
      if (res.status >= 500 || !record(answer)) throw new AdapterError("upstream_unavailable", `Boulevard answered ${res.status}.`);
      const errors = Array.isArray(answer.errors) ? answer.errors.filter(record) : [];
      if (errors.length) {
        const named = errors.find((e) => e.__typename === "BlvdError" && typeof e.code === "string");
        if (named) throw new BlvdError(String(named.code).slice(0, 60));
        if (errors.some((e) => e.code === "MISSING_REQUIRED_SCOPE")) throw new AdapterError("unauthorized", "Boulevard's app on this business lacks a scope this adapter needs (README: Connecting); add it and connect again.");
        if (errors.some((e) => e.code === "UNAUTHENTICATED")) throw new AdapterError("unauthorized", RECONNECT);
        throw new BlvdError("GRAPHQL");
      }
      if (!res.ok || !record(answer.data)) throw new AdapterError("upstream_unavailable", `Boulevard answered ${res.status} without data.`);
      return answer.data as T;
    }
  }

  // ---- Client API -------------------------------------------------------------------------------------------------

  /** `business` with its locations (Booking an Appointment, step 1). */
  async business(): Promise<BlvdBusiness> {
    const d = await this.graphql<{ business: BlvdBusiness | null }>("client", BUSINESS, {});
    if (!d.business || typeof d.business.id !== "string" || typeof d.business.tz !== "string") throw new AdapterError("upstream_unavailable", "Boulevard's business was not in the documented form.");
    return d.business;
  }

  /** `createCart(input: { locationId, clientInformation?, clientMessage? })`: a new cart at the location, with its menu. */
  async createCart(input: { locationId: string; clientInformation?: Record<string, unknown>; clientMessage?: string }, withMenu: boolean): Promise<BlvdCart> {
    const d = await this.graphql<{ createCart: { cart: BlvdCart } | null }>("client", withMenu ? CREATE_CART_MENU : CREATE_CART, { input }, true);
    if (!d.createCart?.cart?.id) throw new AdapterError("upstream_unavailable", "Boulevard's cart was not in the documented form.");
    return d.createCart.cart;
  }

  /** `addCartSelectedBookableItem(input: { id, itemId, itemStaffVariantId? })`: the cart with its item, price and booking questions. */
  async addItem(cartId: string, itemId: string, staffVariantId?: string): Promise<BlvdCart> {
    const input = { id: cartId, itemId, ...(staffVariantId ? { itemStaffVariantId: staffVariantId } : {}) };
    const d = await this.graphql<{ addCartSelectedBookableItem: { cart: BlvdCart } | null }>("client", ADD_ITEM, { input }, true);
    if (!d.addCartSelectedBookableItem?.cart?.id) throw new AdapterError("upstream_unavailable", "Boulevard's cart was not in the documented form.");
    return d.addCartSelectedBookableItem.cart;
  }

  /** `cartBookableDates(id, searchRangeLower, searchRangeUpper, tz)`: the dates with an open time, in `tz`. */
  async bookableDates(cartId: string, lower: string, upper: string, tz: string): Promise<string[]> {
    const d = await this.graphql<{ cartBookableDates: { date: string }[] | null }>("client", DATES, { id: cartId, lower, upper, tz });
    return (d.cartBookableDates ?? []).map((x) => x?.date).filter((x): x is string => typeof x === "string");
  }

  /** `cartBookableTimes(id, searchDate, tz)`: the open start times of one date. */
  async bookableTimes(cartId: string, date: string, tz: string): Promise<BlvdTime[]> {
    const d = await this.graphql<{ cartBookableTimes: BlvdTime[] | null }>("client", TIMES, { id: cartId, date, tz });
    return (d.cartBookableTimes ?? []).filter((t) => t && typeof t.id === "string" && typeof t.startTime === "string");
  }

  /** `cartBookableStaffVariants(id, itemId, bookableTimeId)`: who could give the item at that time, and how long each takes. */
  async staffVariantsAt(cartId: string, itemId: string, timeId: string): Promise<BlvdVariant[]> {
    const d = await this.graphql<{ cartBookableStaffVariants: BlvdVariant[] | null }>("client", VARIANTS_AT, { id: cartId, itemId, timeId });
    return (d.cartBookableStaffVariants ?? []).filter((v) => v && typeof v.duration === "number");
  }

  /** `reserveCartBookableItems(input: { id, bookableTimeId })`: holds the time for the cart (30 minutes). */
  async reserve(cartId: string, timeId: string): Promise<void> {
    await this.graphql("client", RESERVE, { input: { id: cartId, bookableTimeId: timeId } }, true);
  }

  /** `cartClearReservedTime(input: { id })`: gives a reserved time back, after a checkout that did not book. */
  async clearReservation(cartId: string): Promise<void> {
    await this.graphql("client", CLEAR, { input: { id: cartId } }, true);
  }

  /** `checkoutCart(input: { id })`: books what the cart holds. */
  async checkout(cartId: string): Promise<{ completedAt: string | null; appointments: { appointmentId: string; forCartOwner: boolean }[] }> {
    const d = await this.graphql<{ checkoutCart: { cart: { completedAt: string | null }; appointments: { appointmentId: string; forCartOwner: boolean }[] } | null }>("client", CHECKOUT, { input: { id: cartId } }, true);
    if (!d.checkoutCart) throw new AdapterError("upstream_unavailable", "Boulevard's checkout was not in the documented form.");
    return { completedAt: d.checkoutCart.cart?.completedAt ?? null, appointments: Array.isArray(d.checkoutCart.appointments) ? d.checkoutCart.appointments : [] };
  }

  // ---- Admin API --------------------------------------------------------------------------------------------------

  /** `appointment(id)`; null when Boulevard has none by that id. */
  async appointment(id: string): Promise<BlvdAppointment | null> {
    const d = await this.graphql<{ appointment: BlvdAppointment | null }>("admin", APPOINTMENT, { id });
    return d.appointment ?? null;
  }

  /** `node(id)` as a `Cart`: whether it was checked out, and the appointments it booked. */
  async cart(id: string): Promise<{ completedAt: string | null; appointments: BlvdAppointment[] } | null> {
    const d = await this.graphql<{ node: { completedAt?: string | null; appointments?: BlvdAppointment[] | null } | null }>("admin", CART_NODE, { id });
    if (!d.node) return null;
    return { completedAt: d.node.completedAt ?? null, appointments: Array.isArray(d.node.appointments) ? d.node.appointments : [] };
  }

  /** `cancelAppointment(input: { id, reason, notes, notifyClient })`. */
  async cancel(id: string, notes: string): Promise<BlvdAppointment> {
    const d = await this.graphql<{ cancelAppointment: { appointment: BlvdAppointment } | null }>("admin", CANCEL, { input: { id, reason: "CLIENT_CANCEL", notes, notifyClient: true } }, true);
    if (!d.cancelAppointment?.appointment) throw new AdapterError("upstream_unavailable", "Boulevard's cancellation was not in the documented form.");
    return d.cancelAppointment.appointment;
  }

  /** `appointmentRescheduleAvailableTimes(input: { appointmentId, date, tz })`. */
  async rescheduleTimes(appointmentId: string, date: string, tz: string): Promise<{ bookableTimeId: string; startTime: string }[]> {
    const d = await this.graphql<{ appointmentRescheduleAvailableTimes: { availableTimes: { bookableTimeId: string; startTime: string }[] } | null }>("admin", RESCHEDULE_TIMES, { input: { appointmentId, date, tz } }, true);
    return (d.appointmentRescheduleAvailableTimes?.availableTimes ?? []).filter((t) => t && typeof t.bookableTimeId === "string" && typeof t.startTime === "string");
  }

  /** `appointmentReschedule(input: { appointmentId, bookableTimeId, sendNotification })`: the same appointment at its new time. */
  async reschedule(appointmentId: string, bookableTimeId: string): Promise<BlvdAppointment> {
    const d = await this.graphql<{ appointmentReschedule: { appointment: BlvdAppointment } | null }>("admin", RESCHEDULE, { input: { appointmentId, bookableTimeId, sendNotification: true } }, true);
    if (!d.appointmentReschedule?.appointment) throw new AdapterError("upstream_unavailable", "Boulevard's move was not in the documented form.");
    return d.appointmentReschedule.appointment;
  }
}

// ---- The operations, with only the fields this adapter reads ------------------------------------------------------

const LOCATION_FIELDS = "id name tz allowOnlineBooking allowOnlineRescheduling showLocationHours phoneNumber website address { line1 line2 city state province zip country } hours { open start { hour minute } finish { hour minute } }";
export const BUSINESS = `query BizPlugBusiness { business { id name tz website customBookingUrl phoneNumber locations(first: 50) { edges { node { ${LOCATION_FIELDS} } } } } }`;

const MENU = "features { paymentInfoRequired bookingQuestionsEnabled } availableCategories { name availableItems { __typename id name description disabled ... on CartAvailableBookableItem { listDurationRange { min max variable } listPriceRange { min max variable } staffVariants { id duration price staff { id displayName role { name } } } } } }";
export const CREATE_CART_MENU = `mutation BizPlugMenu($input: CreateCartInput!) { createCart(input: $input) { cart { id ${MENU} } } }`;
export const CREATE_CART = "mutation BizPlugCart($input: CreateCartInput!) { createCart(input: $input) { cart { id } } }";
export const ADD_ITEM = "mutation BizPlugItem($input: AddCartSelectedBookableItemInput!) { addCartSelectedBookableItem(input: $input) { cart { id features { paymentInfoRequired bookingQuestionsEnabled } bookingQuestions { id required } selectedItems { id lineTotal } } } }";
export const DATES = "query BizPlugDates($id: ID!, $lower: Date, $upper: Date, $tz: Tz) { cartBookableDates(id: $id, searchRangeLower: $lower, searchRangeUpper: $upper, tz: $tz) { date } }";
export const TIMES = "query BizPlugTimes($id: ID!, $date: Date!, $tz: Tz) { cartBookableTimes(id: $id, searchDate: $date, tz: $tz) { id startTime } }";
export const VARIANTS_AT = "query BizPlugVariants($id: ID!, $itemId: ID!, $timeId: ID!) { cartBookableStaffVariants(id: $id, itemId: $itemId, bookableTimeId: $timeId) { id duration staff { id } } }";
export const RESERVE = "mutation BizPlugReserve($input: ReserveCartBookableItemsInput!) { reserveCartBookableItems(input: $input) { cart { id } } }";
export const CLEAR = "mutation BizPlugClear($input: CartClearReservedTimeInput!) { cartClearReservedTime(input: $input) { cart { id } } }";
export const CHECKOUT = "mutation BizPlugCheckout($input: CheckoutCartInput!) { checkoutCart(input: $input) { cart { id completedAt } appointments { appointmentId forCartOwner } } }";

const APPOINTMENT_FIELDS = "id state startAt endAt cancelled cancellation { reason } locationId appointmentServices { serviceId staffId }";
export const APPOINTMENT = `query BizPlugAppointment($id: ID!) { appointment(id: $id) { ${APPOINTMENT_FIELDS} } }`;
export const CART_NODE = `query BizPlugCartNode($id: ID!) { node(id: $id) { ... on Cart { id completedAt appointments { ${APPOINTMENT_FIELDS} } } } }`;
export const CANCEL = `mutation BizPlugCancel($input: CancelAppointmentInput!) { cancelAppointment(input: $input) { appointment { ${APPOINTMENT_FIELDS} } } }`;
export const RESCHEDULE_TIMES = "mutation BizPlugMoveTimes($input: AppointmentRescheduleAvailableTimesInput!) { appointmentRescheduleAvailableTimes(input: $input) { availableTimes { bookableTimeId startTime } } }";
export const RESCHEDULE = `mutation BizPlugMove($input: AppointmentRescheduleInput!) { appointmentReschedule(input: $input) { appointment { ${APPOINTMENT_FIELDS} } } }`;

// ---- The fields this adapter reads, as the 2026-06 schemas name them ------------------------------------------------

export type BlvdHours = { hour: number | null; minute: number | null } | null;
export type BlvdLocation = {
  id: string;
  name: string;
  tz: string;
  allowOnlineBooking: boolean;
  allowOnlineRescheduling: boolean;
  showLocationHours: boolean;
  phoneNumber?: string | null;
  website?: string | null;
  address?: { line1?: string | null; line2?: string | null; city?: string | null; state?: string | null; province?: string | null; zip?: string | null; country?: string | null } | null;
  /** Seven days, Sunday first. */
  hours?: ({ open: boolean | null; start: BlvdHours; finish: BlvdHours } | null)[] | null;
};
export type BlvdBusiness = { id: string; name: string; tz: string; website: string; customBookingUrl: string | null; phoneNumber: string; locations: { edges: { node: BlvdLocation }[] } | null };
export type BlvdVariant = { id: string; duration: number; price?: number; staff: { id: string; displayName?: string; role?: { name: string } | null } | null };
export type BlvdItem = {
  __typename: string;
  id: string;
  name: string;
  description?: string | null;
  disabled: boolean;
  listDurationRange?: { min: number; max: number; variable: boolean };
  listPriceRange?: { min: number; max: number; variable: boolean };
  staffVariants?: BlvdVariant[];
};
export type BlvdCart = {
  id: string;
  features?: { paymentInfoRequired: boolean; bookingQuestionsEnabled: boolean };
  availableCategories?: { name: string; availableItems: BlvdItem[] }[];
  bookingQuestions?: { id: string; required: boolean }[];
  selectedItems?: { id: string; lineTotal: number | null }[];
};
export type BlvdTime = { id: string; startTime: string };
export type BlvdAppointment = {
  id: string;
  state: "ACTIVE" | "ARRIVED" | "BOOKED" | "CANCELLED" | "CONFIRMED" | "FINAL";
  startAt: string;
  endAt: string;
  cancelled: boolean;
  cancellation?: { reason: string } | null;
  locationId?: string;
  appointmentServices?: { serviceId: string; staffId: string }[];
};
