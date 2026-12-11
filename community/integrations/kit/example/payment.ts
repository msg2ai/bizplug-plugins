/**
 * A whole payment/1 adapter (DRAFT), for reading. Its payment system is a stand-in kept in this process ("Till"):
 * a real adapter makes the same three calls to a payment system's API, on the business's own account.
 *
 *   node example/payment.ts --dev
 */
import { randomBytes } from "node:crypto";
import { bad, createKit, createPaymentApp, json, loadKitConfig, main, page, type AdapterModule, type Kit, type PaymentMode, type Reported } from "../src/index.ts";

type Session = { amount: number; currency: string; mode: PaymentMode; state: Reported["state"]; paidAt?: number; refunded: number; until: number };

/** The stand-in payment system. Two keys open it: `demo-test-key` (test) and `demo-live-key` (live). */
export class Till {
  readonly sessions = new Map<string, Session>();
  modeOf(key: string): PaymentMode | null {
    return key === "demo-test-key" ? "test" : key === "demo-live-key" ? "live" : null;
  }
  open(amount: number, currency: string, mode: PaymentMode, until: number): string {
    const ref = `till_${randomBytes(9).toString("base64url")}`;
    this.sessions.set(ref, { amount, currency, mode, state: "open", refunded: 0, until });
    return ref;
  }
  /** The customer pays on the page. `amount` lets a test pay the wrong sum. */
  pay(ref: string, at: number, amount?: number): boolean {
    const s = this.sessions.get(ref);
    if (!s || s.state !== "open" || at > s.until) return false;
    Object.assign(s, { state: "paid", paidAt: at, ...(amount === undefined ? {} : { amount }) });
    return true;
  }
}

type Connection = { key: string; mode: PaymentMode };

export function tillAdapter(options: { till?: Till; made?: (kit: Kit<Connection>, till: Till) => void } = {}): AdapterModule {
  return {
    id: "payment-example",
    create(env, deps) {
      const cfg = loadKitConfig(env, { id: "payment-example", tokenPrefix: "pay" });
      const kit = createKit<Connection>(cfg, deps);
      const till = options.till ?? new Till();
      options.made?.(kit, till);
      const handle = createPaymentApp<Connection>(kit, {
        async connect(body) {
          const key = String((body.fields as { key?: unknown } | undefined)?.key ?? "");
          const mode = till.modeOf(key);
          if (!mode) throw bad("That key is not a Till key.");
          return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), key, mode }), label: `Till (${mode})` });
        },
        status: async (conn) => json(200, { ok: true, label: `Till (${conn.mode})`, billing: { state: "free" } }),
        async open(conn, request) {
          // A test key never opens a live checkout, nor the other way round.
          if (request.mode !== conn.mode) throw bad(`This connection takes ${conn.mode} payments only.`);
          const expiresAt = kit.now() + 30 * 60_000;
          const reference = till.open(request.amount_minor, request.currency, request.mode, expiresAt);
          return { reference, url: `${kit.base}/pay/${reference}`, expiresAt };
        },
        async state(_conn, checkout) {
          const s = till.sessions.get(checkout.reference);
          if (!s) return { state: "cancelled", mode: checkout.mode };
          if (s.state === "open" && kit.now() > s.until) return { state: "expired", mode: s.mode };
          return { state: s.state, amount_minor: s.amount, currency: s.currency, mode: s.mode, paid_at: s.paidAt, refunded_minor: s.refunded };
        },
        async refund(_conn, checkout, amountMinor) {
          till.sessions.get(checkout.reference)!.refunded += amountMinor;
        },
        // The stand-in's payment page. On a developer's machine only, `?pay=1` pays it.
        async pages(_req, url, path) {
          const m = /^\/pay\/(till_[A-Za-z0-9_-]{12})$/.exec(path);
          const s = m ? till.sessions.get(m[1]) : undefined;
          if (!m || !s) return null;
          if (cfg.local && url.searchParams.get("pay") === "1") return page(200, till.pay(m[1], kit.now()) ? "Paid (stand-in)." : "This page is closed.");
          return page(200, `Till stand-in payment page: ${s.amount} minor units of ${s.currency}, ${s.mode} mode, ${s.state}.`);
        },
      });
      return { cfg, handle, contract: "payment/1" };
    },
  };
}

export const payment = tillAdapter();

if (import.meta.main) await main([payment]);
