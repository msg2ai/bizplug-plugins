/**
 * A stand-in for Loyverse's API v1.0 that answers `fetch` with the documented shapes and field names (the OpenAPI file
 * https://developer.loyverse.com/docs/API-Reference__v1.0.yaml: merchant, stores, categories, items with variants,
 * modifiers, taxes, payment_types, receipts), and the adapter wired to it, with BizPlug's side played by the kit's
 * caller. It pages lists by `limit` and `cursor`, refuses an unknown token (401), and refuses a receipt without a
 * store, a known variant or a quantity, or with more than one payment (the documented restriction), with the
 * documented error list (400). Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

/** A Monday, 13:00 in Lisbon. */
export const NOW = Date.parse("2027-03-01T13:00:00Z");
export const BASE = "https://loyverse.adapter.example";
export const API = "https://api.loyverse.com/v1.0";
export const TOKEN = "fMYgxHEYtcyT8cvtvgi1Za5DRs4vArSyvydlnd9f";
export const STORE = "42dc2cec-6f40-11ea-bde9-1269e7c5a22d";
export const OTHER_STORE = "5a1e6c2e-6f40-11ea-bde9-1269e7c5a22d";
/** The connect fields the demo and a conformance run use. */
export const FIELDS = { access_token: TOKEN, time_zone: "Europe/Lisbon" };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+351 912 345 678" };

export type Call = { method: string; path: string; query: URLSearchParams; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const v = (variant_id: string, price: number | null, more: Record<string, unknown> = {}) => ({ variant_id, sku: `SKU-${variant_id}`, default_pricing_type: price === null ? "VARIABLE" : "FIXED", default_price: price, stores: [{ store_id: STORE, pricing_type: price === null ? "VARIABLE" : "FIXED", price, available_for_sale: true }], ...more });

/** The account as Loyverse's API writes it. */
export function fixtures() {
  return {
    merchant: { id: "b4d08058-dc81-11ea-90b4-1269e7c5a22d", business_name: "Café Aurora", email: "owner@aurora.example", country: "PT", currency: { code: "EUR", decimal_places: 2 }, created_at: "2020-06-04T15:44:20.020Z" },
    stores: [{ id: STORE, name: "Café Aurora Baixa", address: "Rua Augusta 10", city: "Lisboa", state: null, postal_code: "1100-053", country: "PT", phone_number: "+351210000000", description: null, created_at: "2020-06-04T15:44:20.020Z", updated_at: "2020-06-04T15:44:20.020Z", deleted_at: null }],
    categories: [
      { id: "cat-coffee", name: "Coffee", color: "GREY", created_at: "2020-06-04T15:44:20.020Z", deleted_at: null },
      { id: "cat-pastry", name: "Pastry", color: "ORANGE", created_at: "2020-06-04T15:44:20.020Z", deleted_at: null },
      { id: "cat-old", name: "Old", color: "GREY", created_at: "2020-06-04T15:44:20.020Z", deleted_at: "2026-01-01T00:00:00.000Z" },
    ],
    taxes: [
      { id: "tax-iva13", type: "INCLUDED", name: "IVA 13%", rate: 13, stores: [STORE] },
      { id: "tax-iva23", type: "INCLUDED", name: "IVA 23%", rate: 23, stores: [STORE] },
      { id: "tax-added", type: "ADDED", name: "Sales tax", rate: 5.545, stores: [STORE] },
    ],
    modifiers: [
      { id: "mod-milk", name: "Milk", position: 1, stores: [STORE], modifier_options: [{ id: "opt-oat", name: "Oat milk", price: 0.4, position: 1 }, { id: "opt-soy", name: "Soy milk", price: 0.4, position: 2 }, { id: "opt-odd", name: "Odd", price: 0.255, position: 3 }] },
      { id: "mod-extra", name: "Extra shot", position: 2, stores: [OTHER_STORE], modifier_options: [{ id: "opt-shot", name: "Shot", price: 0.6 }] },
    ],
    items: [
      { id: "item-flat", item_name: "Flat white", description: "Double <b>ristretto</b>, steamed milk.", category_id: "cat-coffee", sold_by_weight: false, tax_ids: ["tax-iva13"], modifiers_ids: ["mod-milk", "mod-extra"], image_url: "https://api.loyverse.com/image/flat.jpg", option1_name: null, variants: [v("var-flat", 3.2)], deleted_at: null },
      { id: "item-nata", item_name: "Pastel de nata", category_id: "cat-pastry", tax_ids: ["tax-iva13"], modifiers_ids: [], image_url: null, variants: [v("var-nata", 1.3)] },
      {
        id: "item-bolo", item_name: "Bolo de laranja", category_id: "cat-pastry", tax_ids: ["tax-iva13"], option1_name: "Size",
        variants: [v("var-bolo-slice", 2.5, { option1_value: "Slice" }), v("var-bolo-whole", 18, { option1_value: "Whole", stores: [{ store_id: STORE, pricing_type: "FIXED", price: 18, available_for_sale: false }] })],
      },
      { id: "item-water", item_name: "Água", category_id: "cat-coffee", tax_ids: ["tax-iva23"], variants: [{ variant_id: "var-water", default_pricing_type: "FIXED", default_price: 1.5, stores: [] }] },
      { id: "item-bread", item_name: "Pão por quilo", category_id: "cat-pastry", sold_by_weight: true, variants: [v("var-bread", 4)] },
      { id: "item-open", item_name: "Open price", category_id: "cat-coffee", variants: [v("var-open", null)] },
      { id: "item-usa", item_name: "Imported cookie", category_id: "cat-pastry", tax_ids: ["tax-added"], variants: [v("var-usa", 2)] },
      { id: "item-odd", item_name: "Odd cake", category_id: "cat-pastry", variants: [v("var-odd", 1.333)] },
      { id: "item-gone", item_name: "Gone", category_id: "cat-pastry", variants: [v("var-gone", 1)], deleted_at: "2026-01-01T00:00:00.000Z" },
    ],
    payment_types: [
      { id: "42dd2a55-6f40-11ea-bde9-1269e7c5a22d", name: "Cash", type: "CASH", stores: [STORE] },
      { id: "pt-bizplug", name: "BizPlug", type: "OTHER", stores: [STORE] },
    ],
  };
}

/** The stand-in. `state` is the account (mutable); `receipts` what it was sent; `calls` every request. */
export function fakeLoyverse(opts: { now?: () => number; on?: (c: Call) => Response | undefined } = {}) {
  const now = opts.now ?? Date.now;
  const state = fixtures();
  const tokens = new Set([TOKEN]);
  const calls: Call[] = [];
  const receipts = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  let next = 1001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, details: string, field?: string) => ok({ errors: [{ code, details, ...(field ? { field } : {}) }] }, status);
  const live = (x: { deleted_at?: string | null }) => !x.deleted_at;
  /** A list, paged by `limit` and `cursor` as documented: the last page has no cursor. */
  const paged = (key: string, rows: unknown[], q: URLSearchParams) => {
    const limit = Math.min(Number(q.get("limit") ?? 50), 250);
    const from = Number(q.get("cursor") ?? 0);
    const page = rows.slice(from, from + limit);
    return ok({ [key]: page, ...(from + limit < rows.length ? { cursor: String(from + limit) } : {}) });
  };
  const ids = (q: URLSearchParams, name: string) => (q.get(name) ? q.get(name)!.split(",") : null);
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname.replace(/^\/v1\.0/, ""), query: u.searchParams, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (!url.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Loyverse was asked for another address: ${u.origin}`);
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !tokens.has(auth)) return error(401, "UNAUTHORIZED", "Authorization data is missing or invalid");
    const p = call.path;
    const q = u.searchParams;
    if (init.method === "GET") {
      if (p === "/merchant/") return ok(state.merchant);
      if (p === "/stores") return paged("stores", state.stores.filter(live), q);
      if (p === "/categories") return paged("categories", state.categories.filter(live), q);
      if (p === "/modifiers") return paged("modifiers", state.modifiers, q);
      if (p === "/taxes") return paged("taxes", state.taxes, q);
      if (p === "/payment_types") return paged("payment_types", state.payment_types, q);
      if (p === "/items") {
        const only = ids(q, "items_ids");
        return paged("items", state.items.filter((i) => live(i) && (!only || only.includes(i.id))), q);
      }
      if (p === "/receipts") {
        const rows = [...receipts.values()].filter((r) => (!q.get("order") || r.order === q.get("order")) && (!q.get("store_id") || r.store_id === q.get("store_id")));
        return paged("receipts", rows.reverse(), q);
      }
      const one = /^\/receipts\/([^/]+)$/.exec(p);
      if (one) return receipts.has(decodeURIComponent(one[1])) ? ok(receipts.get(decodeURIComponent(one[1]))) : error(404, "NOT_FOUND", "The resource was not found", "receipt_number");
    }
    if (init.method === "POST" && p === "/receipts") {
      const b = call.body ?? {};
      if (typeof b.store_id !== "string") return error(400, "MISSING_REQUIRED_PARAMETER", "store_id is required", "store_id");
      if (!state.stores.some((s) => s.id === b.store_id)) return error(404, "NOT_FOUND", "The resource was not found", "store_id");
      if (Array.isArray(b.payments) && b.payments.length > 1) return error(400, "INVALID_VALUE", "Only one payment can be applied to a receipt", "payments");
      for (const pay of b.payments ?? []) if (!state.payment_types.some((t) => t.id === pay.payment_type_id)) return error(404, "NOT_FOUND", "The resource was not found", "payment_type_id");
      let total = 0;
      let tax = 0;
      const lines = [];
      for (const l of b.line_items ?? []) {
        if (typeof l.variant_id !== "string" || typeof l.quantity !== "number") return error(400, "MISSING_REQUIRED_PARAMETER", "variant_id and quantity are required", "line_items");
        const item = state.items.find((i) => i.variants.some((x) => x.variant_id === l.variant_id));
        const variant = item?.variants.find((x) => x.variant_id === l.variant_id);
        if (!item || !variant) return error(404, "NOT_FOUND", "The resource was not found", "variant_id");
        const price = typeof l.price === "number" ? l.price : (variant.default_price ?? 0);
        const mods = (l.line_modifiers ?? []).map((m: { modifier_option_id: string; price?: number }) => {
          const opt = state.modifiers.flatMap((x) => x.modifier_options.map((o) => ({ ...o, modifier: x }))).find((o) => o.id === m.modifier_option_id);
          return { id: opt?.modifier.id, modifier_option_id: m.modifier_option_id, name: opt?.modifier.name, option: opt?.name, price: m.price ?? opt?.price ?? 0, money_amount: round2((m.price ?? opt?.price ?? 0) * l.quantity) };
        });
        if (mods.some((m: { id?: string }) => !m.id)) return error(404, "NOT_FOUND", "The resource was not found", "modifier_option_id");
        const gross = round2((price + mods.reduce((s: number, m: { price: number }) => s + m.price, 0)) * l.quantity);
        const lineTaxes = (l.line_taxes ?? []).map((t: { id: string }) => state.taxes.find((x) => x.id === t.id)).filter(Boolean);
        for (const t of lineTaxes) if (t.type === "INCLUDED") tax += round2((gross * t.rate) / (100 + t.rate));
        total += gross;
        lines.push({ id: `li-${lines.length}`, item_id: item.id, variant_id: variant.variant_id, item_name: item.item_name, quantity: l.quantity, price, gross_total_money: gross, total_money: gross, line_note: l.line_note ?? null, line_taxes: lineTaxes, line_modifiers: mods });
      }
      const at = new Date(now()).toISOString();
      const r = { receipt_number: `1-${next++}`, note: b.note ?? null, receipt_type: "SALE", refund_for: null, order: b.order ?? null, created_at: at, updated_at: at, source: b.source ?? "My app", receipt_date: b.receipt_date ?? at, cancelled_at: null, total_money: round2(total), total_tax: round2(tax), store_id: b.store_id, employee_id: null, pos_device_id: null, customer_id: null, dining_option: null, line_items: lines, payments: (b.payments ?? []).map((pay: { payment_type_id: string; paid_at?: string }) => ({ ...pay, money_amount: round2(total) })) };
      receipts.set(r.receipt_number, r);
      return ok(r);
    }
    return error(404, "NOT_FOUND", "The resource was not found");
  };

  /** The calls made so far to paths that start with `part`, with `method` when given. */
  const to = (part: string, method?: string) => calls.filter((c) => c.path.startsWith(part) && (!method || c.method === method));
  return { fetch, state, calls, to, receipts, tokens };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeLoyverse>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeLoyverse({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "loyverse", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
