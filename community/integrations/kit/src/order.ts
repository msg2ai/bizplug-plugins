/**
 * The `order/1` contract (DRAFT, contracts/order-1.md): a restaurant's or shop's menu, a signed price for a basket,
 * and an order placed from that price. What BizPlug asks is read and checked here the same way for every adapter, and
 * `createOrderApp` serves the contract's routes around the adapter's own functions, with everything stay/1 adapters
 * get from the kit (token, signature, offers, store, refs, links: app.ts `createContractApp`).
 *
 * BizPlug does not call order/1 yet: this is the reference the first adapters are built against.
 */
import { AdapterError, bad } from "./errors.ts";
import { readNote } from "./customer.ts";
import { createContractApp, within, type Handler } from "./app.ts";
import type { Conn, Kit } from "./kit.ts";

/** An item, variant or option id: what a menu answers and a basket sends back. */
export const MENU_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** At most this many lines in a basket, and this many of one line. */
export const MAX_LINES = 50;
export const MAX_QUANTITY = 99;
export const MAX_OPTIONS = 20;
/** A requested time may be at most this far ahead. */
export const MAX_AHEAD_MS = 14 * 86_400_000;
/** A requested time a little in the past (a slow chat) is still "now". */
const PAST_SLACK_MS = 5 * 60_000;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type BasketLine = { item: string; variant?: string; options: string[]; quantity: number };
export type Fulfilment = { type: "pickup" | "delivery"; when: "asap" | string; postal_code?: string };
/** What POST /v1/quote asks about, normalised (options sorted): the `request` an order offer signs. */
export type Basket = { items: BasketLine[]; fulfilment: Fulfilment };
export type DeliveryAddress = { line1: string; line2?: string; city: string; postal_code: string; country?: string };

const id = (v: unknown, field: string) => {
  if (typeof v !== "string" || !MENU_ID.test(v)) throw bad(`${field} must be an id from /v1/menu.`);
  return v;
};

/** A date-time as the contracts write it (UTC, ending in Z), as ms; NaN otherwise. */
export const dateTime = (v: unknown): number => (typeof v === "string" && DATE_TIME.test(v) ? Date.parse(v) : NaN);

/**
 * The basket and fulfilment of POST /v1/quote (and repeated in POST /v1/order): 1 to 50 lines of a menu item, an
 * optional variant, up to 20 options and a quantity from 1 to 99; pickup or delivery, as soon as possible or at a
 * time from now to 14 days ahead. Throws a 400 that names the field.
 */
export function readBasket(body: Record<string, unknown>, now: number = Date.now()): Basket {
  const raw = body.items;
  if (!Array.isArray(raw) || !raw.length) throw bad("items must be a list of at least one line.");
  if (raw.length > MAX_LINES) throw bad(`items has more than ${MAX_LINES} lines.`);
  const items = raw.map((l, i): BasketLine => {
    const f = `items[${i}]`;
    if (!l || typeof l !== "object" || Array.isArray(l)) throw bad(`${f} must be an object.`);
    const line = l as Record<string, unknown>;
    const item = id(line.item, `${f}.item`);
    const variant = line.variant === undefined || line.variant === null ? undefined : id(line.variant, `${f}.variant`);
    const q = line.quantity;
    if (!Number.isInteger(q) || (q as number) < 1 || (q as number) > MAX_QUANTITY) throw bad(`${f}.quantity must be a whole number from 1 to ${MAX_QUANTITY}.`);
    const opts = line.options === undefined ? [] : line.options;
    if (!Array.isArray(opts) || opts.length > MAX_OPTIONS) throw bad(`${f}.options must be a list of at most ${MAX_OPTIONS} ids.`);
    const options = opts.map((o, j) => id(o, `${f}.options[${j}]`));
    if (new Set(options).size !== options.length) throw bad(`${f}.options names an option twice.`);
    return { item, ...(variant ? { variant } : {}), options: options.sort(), quantity: q as number };
  });
  return { items, fulfilment: readFulfilment(body.fulfilment, now) };
}

function readFulfilment(v: unknown, now: number): Fulfilment {
  const f = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  if (!f) throw bad("fulfilment is required.");
  if (f.type !== "pickup" && f.type !== "delivery") throw bad("fulfilment.type must be pickup or delivery.");
  let when: string;
  if (f.when === undefined || f.when === "asap") when = "asap";
  else {
    const at = dateTime(f.when);
    if (Number.isNaN(at)) throw bad('fulfilment.when must be "asap" or a UTC date-time (2027-03-12T18:30:00Z).');
    if (at < now - PAST_SLACK_MS) throw bad("fulfilment.when has passed.");
    if (at > now + MAX_AHEAD_MS) throw bad("fulfilment.when is more than 14 days ahead.");
    when = new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (f.type === "pickup") return { type: "pickup", when };
  const pc = typeof f.postal_code === "string" ? f.postal_code.trim().toUpperCase() : "";
  if (!/^[A-Z0-9][A-Z0-9 -]{1,10}$/.test(pc)) throw bad("fulfilment.postal_code is required for delivery.");
  return { type: "delivery", when, postal_code: pc };
}

/**
 * What only POST /v1/order carries beside the basket: a note per line (by position, as typed: "no onions"), a note for
 * the whole order, and for delivery the address, whose postal code must be the one quoted.
 */
export function readOrderExtras(body: Record<string, unknown>, basket: Basket): { lineNotes: string[]; note: string; address?: DeliveryAddress } {
  const raw = Array.isArray(body.items) ? body.items : [];
  const lineNotes = basket.items.map((_, i) => readNote((raw[i] as Record<string, unknown> | undefined)?.note));
  const note = readNote(body.note, 500);
  if (basket.fulfilment.type !== "delivery") return { lineNotes, note };
  const a = ((body.fulfilment as Record<string, unknown> | undefined)?.address ?? null) as Record<string, unknown> | null;
  const line1 = readNote(a?.line1, 200);
  const city = readNote(a?.city, 100);
  const postal = readNote(a?.postal_code, 12).toUpperCase();
  if (!line1 || !city) throw bad("fulfilment.address needs line1 and city for delivery.");
  if (postal !== basket.fulfilment.postal_code) throw bad("fulfilment.address.postal_code is not the one quoted.");
  const line2 = readNote(a?.line2, 200);
  const country = readNote(a?.country, 2).toUpperCase();
  return { lineNotes, note, address: { line1, ...(line2 ? { line2 } : {}), city, postal_code: postal, ...(/^[A-Z]{2}$/.test(country) ? { country } : {}) } };
}

/** The methods of order/1 §7. */
export const ORDER_METHODS = ["host_confirms", "bizplug_checkout", "partner_link"] as const;
export type OrderMethod = (typeof ORDER_METHODS)[number];

export function readMethod(body: Record<string, unknown>, allowed: readonly string[]): OrderMethod {
  const m = body.method;
  if (typeof m !== "string" || !(ORDER_METHODS as readonly string[]).includes(m)) throw bad(`method must be one of ${ORDER_METHODS.join(", ")}.`);
  if (!allowed.includes(m)) throw bad(`This adapter does not take orders by ${m}.`);
  return m as OrderMethod;
}

export type OrderAdapter<T extends object> = {
  /** As in stay/1 §10. */
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/location: the business, its address, hours, currency and how it takes orders. */
  location: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/menu. */
  menu: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/quote: a signed price for a basket. */
  quote: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/order: places a signed quote. */
  order: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/order/{id}. */
  orderState?: (conn: Conn<T>, id: string) => Promise<Response>;
  /** POST /v1/order/{id}/confirm, for bizplug_checkout. */
  confirm?: (conn: Conn<T>, id: string, body: Record<string, unknown>) => Promise<Response>;
  /** DELETE /v1/order/{id}: releases a hold, or withdraws a request the business has not accepted yet. */
  cancel?: (conn: Conn<T>, id: string) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  mayForward?: (target: URL) => boolean;
  deadlines?: { read: number; write: number };
};

export function createOrderApp<T extends object>(kit: Kit<T>, adapter: OrderAdapter<T>): Handler {
  return createContractApp<T>(kit, {
    contract: "order/1",
    signed: ["/v1/order"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    mayForward: adapter.mayForward,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/location" && m === "GET") return within(d.read, adapter.location(conn));
      if (path === "/v1/menu" && m === "GET") return within(d.read, adapter.menu(conn, url));
      if (path === "/v1/quote" && m === "POST") return within(d.read, adapter.quote(conn, body));
      if (path === "/v1/order" && m === "POST") return within(d.write, adapter.order(conn, body));
      const one = /^\/v1\/order\/([A-Za-z0-9_-]{1,128})(\/confirm)?$/.exec(path);
      if (one && !one[2] && m === "GET" && adapter.orderState) return within(d.read, adapter.orderState(conn, one[1]));
      if (one && !one[2] && m === "DELETE" && adapter.cancel) return within(d.write, adapter.cancel(conn, one[1]));
      if (one && one[2] && m === "POST" && adapter.confirm) return within(d.write, adapter.confirm(conn, one[1], body));
      return null;
    },
  });
}

/** An order id this adapter did not make for this connection. */
export const unknownOrder = () => new AdapterError("not_found", "No such order on this connection.");
