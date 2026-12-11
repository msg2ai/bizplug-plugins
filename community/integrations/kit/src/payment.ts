/**
 * The `payment/1` contract (DRAFT, contracts/payment-1.md): a business's own payment system behind one set of calls.
 * The business is the merchant; the customer pays on the payment system's own page; no money and no card detail
 * passes through BizPlug or the adapter.
 *
 *   checkout  a payment page for one order: one per order reference, however often it is asked for
 *   receipt   what the payment system says about it now, signed by the adapter: paid only for the amount, the
 *             currency and the mode the checkout was opened with
 *   refund    all or part of a paid checkout, once per refund id
 *
 * A checkout id carries, tagged for its connection, what was asked (order, amount, currency, mode) and the payment
 * system's own reference: nothing about a checkout is stored, and nobody else's token opens it.
 *
 * BizPlug does not call payment/1 yet.
 */
import { createHash } from "node:crypto";
import { b64u, fromB64u } from "./b64.ts";
import { AdapterError, bad } from "./errors.ts";
import { signJws } from "./jws.ts";
import { priceable } from "./money.ts";
import { createContractApp, json, plain, within, type Handler } from "./app.ts";
import { placeOnce } from "./once.ts";
import { isoSeconds, publicHttps } from "./stay.ts";
import { MAC_BYTES } from "./vault.ts";
import type { Conn, Kit } from "./kit.ts";

/** BizPlug's reference for the order being paid: one reference, one checkout. */
export const ORDER_REF = /^[A-Za-z0-9_-]{8,64}$/;
/** BizPlug's id for a refund: one id, one refund. */
export const REFUND_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The payment system's own reference for a checkout is at most this long. */
export const MAX_REFERENCE = 200;
export const PAYMENT_MODES = ["test", "live"] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
/** What a receipt may say (payment/1 §5). Only `paid` and `partly_refunded` mean the business holds the money. */
export const PAYMENT_STATES = ["open", "paid", "partly_refunded", "refunded", "expired", "cancelled", "mismatch"] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];
/** No checkout above this many minor units. */
const MAX_MINOR = 1e12;

/** POST /v1/checkout: what BizPlug asks to be paid. */
export type CheckoutRequest = {
  order_ref: string;
  amount_minor: number;
  currency: string;
  mode: PaymentMode;
  /** One line the payment page shows: what is being paid for. */
  description: string;
  /** Where the payment page sends the customer afterwards, paid or not. */
  return_url: string;
};

/** A checkout as its id carries it. */
export type Checkout = { reference: string; order_ref: string; amount_minor: number; currency: string; mode: PaymentMode };

/** What the adapter reads from the payment system about one checkout. */
export type Reported = {
  state: "open" | "paid" | "expired" | "cancelled";
  /** What was paid, as the payment system says it: required when `paid`. */
  amount_minor?: number;
  currency?: string;
  mode: PaymentMode;
  /** When it was paid (ms). */
  paid_at?: number;
  /** How much of it has been refunded, in total. */
  refunded_minor?: number;
};

export function readCheckout(body: Record<string, unknown>, local = false): CheckoutRequest {
  if (typeof body.order_ref !== "string" || !ORDER_REF.test(body.order_ref)) throw bad("order_ref must be 8 to 64 letters, digits, _ or -.");
  if (!Number.isSafeInteger(body.amount_minor) || (body.amount_minor as number) <= 0 || (body.amount_minor as number) > MAX_MINOR) throw bad("amount_minor must be a whole number above 0, in the currency's minor unit.");
  if (typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency) || !priceable(body.currency)) throw bad("currency must be a three-letter code whose minor unit is the same everywhere (kit/src/money.ts).");
  if (!(PAYMENT_MODES as readonly unknown[]).includes(body.mode)) throw bad("mode must be test or live.");
  const description = plain(body.description, 120);
  if (!description) throw bad("description is required.");
  const back = typeof body.return_url === "string" ? body.return_url : "";
  if (!publicHttps(back) && !(local && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(back))) throw bad("return_url must be an https address.");
  return { order_ref: body.order_ref, amount_minor: body.amount_minor as number, currency: body.currency, mode: body.mode as PaymentMode, description, return_url: back };
}

/** POST /v1/checkout/{id}/refund: BizPlug's id for the refund, and an amount when it is not the whole of what is left. */
export function readRefund(body: Record<string, unknown>): { refund_id: string; amount_minor?: number } {
  if (typeof body.refund_id !== "string" || !REFUND_ID.test(body.refund_id)) throw bad("refund_id must be 8 to 64 letters, digits, _ or -.");
  if (body.amount_minor === undefined || body.amount_minor === null) return { refund_id: body.refund_id };
  if (!Number.isSafeInteger(body.amount_minor) || (body.amount_minor as number) <= 0) throw bad("amount_minor must be a whole number above 0.");
  return { refund_id: body.refund_id, amount_minor: body.amount_minor as number };
}

/**
 * What a receipt says, from what the payment system reported and what the checkout was opened for. Paid only when the
 * amount, the currency and the mode are the checkout's own: anything else that claims to be paid is `mismatch`.
 */
export function receiptState(checkout: Checkout, r: Reported): { state: PaymentState; refunded_minor: number } {
  if (r.state !== "paid") return { state: r.state, refunded_minor: 0 };
  if (r.amount_minor !== checkout.amount_minor || r.currency !== checkout.currency || r.mode !== checkout.mode) return { state: "mismatch", refunded_minor: 0 };
  const refunded = Number.isSafeInteger(r.refunded_minor) && r.refunded_minor! > 0 ? Math.min(r.refunded_minor!, checkout.amount_minor) : 0;
  return { state: refunded === 0 ? "paid" : refunded >= checkout.amount_minor ? "refunded" : "partly_refunded", refunded_minor: refunded };
}

export type PaymentAdapter<T extends object> = {
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /**
   * Opens a payment page for `request` on the business's own account, and answers the payment system's reference
   * for it, the page's address and when it closes (ms). Throw `bad(...)` when this connection cannot take the
   * request's mode or currency. Called once per order reference.
   */
  open: (conn: Conn<T>, request: CheckoutRequest) => Promise<{ reference: string; url: string; expiresAt: number }>;
  /** What the payment system says about a checkout now. Always asked of the payment system, never remembered. */
  state: (conn: Conn<T>, checkout: Checkout) => Promise<Reported>;
  /** Refunds `amountMinor` of a paid checkout. Leave out when the payment system cannot. Called once per refund id. */
  refund?: (conn: Conn<T>, checkout: Checkout, amountMinor: number, refundId: string) => Promise<void>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  hooks?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  deadlines?: { read: number; write: number };
};

const SEP = "\u001f";

/** payment/1's routes. BizPlug's signature is required on every call. */
export function createPaymentApp<T extends object>(kit: Kit<T>, adapter: PaymentAdapter<T>): Handler {
  const tagged = (conn: Conn<T>, payload: string) => `pay\u001e${conn.id}\u001e${payload}`;

  function mint(conn: Conn<T>, c: Checkout): string {
    if (!c.reference || c.reference.length > MAX_REFERENCE || /[\u0000-\u001f]/.test(c.reference)) throw new Error(`A payment reference is plain text, at most ${MAX_REFERENCE} characters.`);
    const payload = [c.reference, c.order_ref, c.amount_minor, c.currency, c.mode].join(SEP);
    return b64u(Buffer.concat([Buffer.from(payload, "utf8"), kit.vault.mac("ref", tagged(conn, payload))]));
  }

  function open(conn: Conn<T>, id: string): Checkout {
    const raw = fromB64u(id);
    const payload = raw.length > MAC_BYTES && b64u(raw) === id ? raw.subarray(0, raw.length - MAC_BYTES).toString("utf8") : "";
    const p = payload.split(SEP);
    if (p.length !== 5 || !kit.vault.macOk("ref", tagged(conn, payload), raw.subarray(raw.length - MAC_BYTES))) throw new AdapterError("not_found", "No such checkout.");
    return { reference: p[0], order_ref: p[1], amount_minor: Number(p[2]), currency: p[3], mode: p[4] as PaymentMode };
  }

  async function receipt(conn: Conn<T>, id: string, checkout: Checkout): Promise<Response> {
    const reported = await adapter.state(conn, checkout);
    const { state, refunded_minor } = receiptState(checkout, reported);
    const body = {
      kind: "payment_receipt",
      contract: "payment/1",
      node_id: kit.cfg.listingId,
      checkout_id: id,
      order_ref: checkout.order_ref,
      amount_minor: checkout.amount_minor,
      currency: checkout.currency,
      mode: checkout.mode,
      state,
      refunded_minor,
      ...(state !== "open" && state !== "expired" && state !== "cancelled" && state !== "mismatch" && reported.paid_at ? { paid_at: isoSeconds(reported.paid_at) } : {}),
      checked_at: isoSeconds(kit.now()),
    };
    return json(200, { receipt: body, signature: { jws: signJws(body, kit.cfg.signingKey, kit.cfg.publicKey.kid!) } });
  }

  async function checkout(conn: Conn<T>, body: Record<string, unknown>): Promise<Response> {
    const request = readCheckout(body, kit.cfg.local);
    const answer = await placeOnce(kit.store, {
      key: kit.secrets.name("payment-order", conn.id, request.order_ref),
      // The same order asked again for another amount, currency or mode is refused, not opened a second time.
      method: `${request.amount_minor} ${request.currency} ${request.mode}`,
      expired: false,
      name: kit.cfg.name,
      work: async () => {
        const made = await adapter.open(conn, request);
        if (!publicHttps(made.url) && !(kit.cfg.local && made.url.startsWith("http://"))) throw new AdapterError("upstream_unavailable", "The payment system gave no page to pay on.");
        return { id: mint(conn, { reference: made.reference, order_ref: request.order_ref, amount_minor: request.amount_minor, currency: request.currency, mode: request.mode }), url: made.url, expires_at: isoSeconds(made.expiresAt) };
      },
    }).catch((e) => {
      if (e instanceof AdapterError && e.message.includes("another way")) throw bad("This order_ref already has a checkout for another amount, currency or mode.");
      throw e;
    });
    return json(200, { ...answer, order_ref: request.order_ref, amount_minor: request.amount_minor, currency: request.currency, mode: request.mode, state: "open" });
  }

  async function refund(conn: Conn<T>, id: string, body: Record<string, unknown>): Promise<Response> {
    const c = open(conn, id);
    const r = readRefund(body);
    if (!adapter.refund) throw new AdapterError("unavailable", "A refund cannot be made here; the business refunds in its payment system.");
    const key = b64u(createHash("sha256").update(`${conn.id}${SEP}${id}${SEP}${r.refund_id}`).digest().subarray(0, 16));
    await placeOnce(kit.store, {
      key: `refund:${key}`,
      method: String(r.amount_minor ?? "rest"),
      expired: false,
      name: kit.cfg.name,
      work: async () => {
        const now = receiptState(c, await adapter.state(conn, c));
        if (now.state !== "paid" && now.state !== "partly_refunded") throw new AdapterError("unavailable", "Only a paid checkout can be refunded.");
        const left = c.amount_minor - now.refunded_minor;
        const amount = r.amount_minor ?? left;
        if (amount > left) throw bad("amount_minor is more than what is left to refund.");
        await adapter.refund!(conn, c, amount, r.refund_id);
        return { amount_minor: amount };
      },
    });
    return receipt(conn, id, c);
  }

  return createContractApp<T>(kit, {
    contract: "payment/1",
    signed: ["/v1/"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    hooks: adapter.hooks,
    deadlines: adapter.deadlines,
    route(conn, m, path, _url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/checkout" && m === "POST") return within(d.write, checkout(conn, body));
      const one = /^\/v1\/checkout\/([A-Za-z0-9_-]{24,600})(\/refund)?$/.exec(path);
      if (one && !one[2] && m === "GET") return within(d.read, Promise.resolve().then(() => receipt(conn, one[1], open(conn, one[1]))));
      if (one && one[2] && m === "POST") return within(d.write, Promise.resolve().then(() => refund(conn, one[1], body)));
      return null;
    },
  });
}
