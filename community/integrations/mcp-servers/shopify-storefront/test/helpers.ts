/**
 * A stand-in for a Shopify store's MCP endpoint, answering `fetch` in the shapes Shopify's own demo store answered on
 * 11 December 2026 (src/system.ts lists them), and the adapter wired to it, with BizPlug's side played by the kit's
 * caller. No network and no store: `npm test` and `npm run demo` run on this.
 *
 * As the real one: it does not know `server/discover`, takes the `initialize` handshake, answers every tool in
 * `structuredContent`, wants `meta["ucp-agent"].profile` on every call, gives at most 10 variants of a product, and
 * lets only its cart say what can really be bought (`sellable: false`: "available" in the catalog, refused in a cart).
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

/** A Monday, 12:00 in Lisbon. */
export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://shopify-storefront.adapter.example";
export const STORE = "linen-and-thread.example";
/** The connect fields the demo and a conformance run use. */
export const FIELDS = { store: STORE, name: "Linen & Thread", timezone: "Europe/Lisbon", prices_include_tax: "yes" };
export const PROFILE = `${BASE}/ucp-profile.json`;
const IMG = "https://cdn.shop.example/img";

export type ToolCall = { host: string; tool: string; args: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Rpc = { host: string; method: string };
type V = { id: string; title: string; sku: string; amount: number; available: boolean; options: [string, string][]; image?: string; sellable?: boolean; stock?: number };
type P = { id: string; title: string; html: string; images: string[]; options: [string, string[]][]; variants: V[] };

/** The store's products: a blazer in three variants, and three things sold as they are. */
export function products(): P[] {
  return [
    {
      id: "101", title: "Linen blazer", html: "<p>Unlined, <b>washed</b> linen.</p>", images: [`${IMG}/blazer.jpg`, "http://insecure.example/x.jpg"], options: [["Colour", ["Black", "Navy"]], ["Size", ["M", "L"]]],
      variants: [
        { id: "1011", title: "Black / M", sku: "LB-BM", amount: 12900, available: true, options: [["Colour", "Black"], ["Size", "M"]], image: `${IMG}/blazer-black.jpg` },
        { id: "1012", title: "Black / L", sku: "LB-BL", amount: 13900, available: false, options: [["Colour", "Black"], ["Size", "L"]] },
        { id: "1013", title: "Navy / M", sku: "", amount: 12900, available: true, options: [["Colour", "Navy"], ["Size", "M"]] },
      ],
    },
    { id: "102", title: "Canvas tote", html: "", images: [`${IMG}/tote.jpg`], options: [["Title", ["Default Title"]]], variants: [{ id: "1021", title: "Default Title", sku: "TOTE-1", amount: 2450, available: true, options: [["Title", "Default Title"]] }] },
    { id: "103", title: "Linen socks", html: "", images: [], options: [], variants: [{ id: "1031", title: "Default Title", sku: "", amount: 900, available: false, options: [] }] },
    { id: "104", title: "Scented candle", html: "", images: [], options: [], variants: [{ id: "1041", title: "Default Title", sku: "", amount: 1250, available: true, options: [] }] },
  ];
}

const pgid = (id: string) => `gid://shopify/Product/${id}`;
const vgid = (id: string) => `gid://shopify/ProductVariant/${id}`;

/**
 * `on` may answer any tool call itself (a result's `structuredContent`, or a Response); `stores` are the hosts that
 * are Shopify stores; `currency` is what every price is in.
 */
export function fakeStore(opts: { now?: () => number; stores?: string[]; products?: P[]; currency?: string; continueHost?: string; discount?: number; on?: (c: ToolCall) => Record<string, unknown> | Response | undefined } = {}) {
  const now = opts.now ?? Date.now;
  const stores = new Set(opts.stores ?? [STORE]);
  const catalog = opts.products ?? products();
  const currency = opts.currency ?? "EUR";
  const calls: ToolCall[] = [];
  const rpcs: Rpc[] = [];
  const carts = new Map<string, { lines: { variant: string; quantity: number }[]; cancelled: boolean; host: string }>();
  let next = 1;
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
  const ucp = { version: "2026-08-25", status: "success" };

  const variantOf = (p: P, v: V) => ({
    id: vgid(v.id), sku: v.sku, title: v.title, description: { html: p.html }, price: { amount: v.amount, currency }, availability: { available: v.available },
    options: v.options.map(([name, label]) => ({ name, label })), media: v.image ? [{ type: "image", url: v.image, alt_text: "" }] : [], checkout_url: `https://${STORE}/cart/${v.id}:1`,
  });
  const productOf = (p: P, variants: V[]) => ({
    id: pgid(p.id), title: p.title, handle: p.title.toLowerCase().replace(/\W+/g, "-"), description: { html: p.html }, url: `https://${STORE}/products/${p.id}`,
    price_range: { min: { amount: Math.min(...p.variants.map((v) => v.amount)), currency }, max: { amount: Math.max(...p.variants.map((v) => v.amount)), currency } },
    variants: variants.map((v) => variantOf(p, v)), options: p.options.map(([name, values]) => ({ name, values: values.map((label) => ({ label })) })),
    media: p.images.map((url) => ({ type: "image", url, alt_text: "" })), categories: [{ value: "gid://shopify/TaxonomyCategory/aa-1", taxonomy: "shopify" }],
  });

  function tool(call: ToolCall): { data: Record<string, unknown>; isError?: boolean } {
    const a = call.args;
    if (call.tool === "search_catalog") {
      const words = String(a.catalog?.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const found = catalog.filter((p) => words.every((w) => `${p.title} ${p.html}`.toLowerCase().includes(w)));
      const limit = Number(a.catalog?.pagination?.limit ?? 10);
      const from = a.catalog?.pagination?.cursor ? Number(Buffer.from(String(a.catalog.pagination.cursor), "base64").toString()) : 0;
      const more = found.length > from + limit;
      return { data: { ucp, products: found.slice(from, from + limit).map((p) => productOf(p, p.variants.slice(0, 10))), pagination: { has_next_page: more, ...(more ? { cursor: Buffer.from(String(from + limit)).toString("base64") } : {}) }, messages: [] } };
    }
    if (call.tool === "lookup_catalog") {
      const ids: string[] = a.catalog?.ids ?? [];
      if (ids.length > 10) return { data: { ucp: { ...ucp, status: "error" }, messages: [{ type: "error", code: "invalid", content: "At most 10 ids." }] }, isError: true };
      const out: Record<string, unknown>[] = [];
      const messages: Record<string, unknown>[] = [];
      for (const id of ids) {
        const p = catalog.find((x) => pgid(x.id) === id) ?? catalog.find((x) => x.variants.some((v) => vgid(v.id) === id));
        if (!p) messages.push({ type: "info", code: "not_found", content: id });
        // A product id answers its featured variant, a variant id that variant.
        else out.push(productOf(p, [p.variants.find((v) => vgid(v.id) === id) ?? p.variants[0]]));
      }
      return { data: { ucp, products: out, messages } };
    }
    const failed = (messages: Record<string, unknown>[], more: Record<string, unknown> = {}) => ({ data: { ucp: { ...ucp, status: "error" }, ...more, messages }, isError: true });
    // The cart as the store has it now, priced now: bare, as the demo store answers it.
    const shown = (key: string, messages: Record<string, unknown>[] = []) => {
      const cart = carts.get(key)!;
      const lines = cart.lines.map((l) => ({ ...l, v: catalog.flatMap((p) => p.variants).find((v) => v.id === l.variant) })).filter((l) => l.v);
      const subtotal = lines.reduce((s2, l) => s2 + l.v!.amount * l.quantity, 0);
      return {
        ucp, id: `gid://shopify/Cart/${key}?key=k`, currency, messages,
        line_items: lines.map((l, i) => ({ id: `gid://shopify/CartLine/${i}?cart=${key}`, item: { id: vgid(l.variant), title: l.v!.title, price: l.v!.amount }, quantity: l.quantity, totals: [] })),
        totals: [{ type: "subtotal", amount: subtotal - (opts.discount ?? 0), display_text: "Subtotal" }, { type: "tax", amount: 0, display_text: "Tax" }, { type: "total", amount: subtotal - (opts.discount ?? 0), display_text: "Total" }],
        continue_url: `https://${opts.continueHost ?? cart.host}/cart/c/${key}?key=secret`, expires_at: new Date(now() + 30 * 86_400_000).toISOString(),
      };
    };
    if (call.tool === "create_cart") {
      const asked: { gid: string; quantity: number }[] = (a.cart?.line_items ?? []).map((l: { quantity: number; item: { id: string } }) => ({ gid: l.item.id, quantity: l.quantity }));
      const known = asked.map((l) => catalog.flatMap((p) => p.variants).find((v) => vgid(v.id) === l.gid));
      const no = known.flatMap((v, i) => (!v || v.sellable === false || !v.available ? [{ type: "error", content_type: "plain", code: "item_unavailable", content: "Item cannot be purchased", severity: "recoverable", path: `$.add_items[${i}]` }] : []));
      if (no.length) return failed(no, { id: "", line_items: [], totals: [] });
      const key = `c${next++}`;
      // One line for each variant, as a store's cart keeps them, and never more than it has.
      const sums = new Map<string, number>();
      asked.forEach((l, i) => sums.set(known[i]!.id, (sums.get(known[i]!.id) ?? 0) + l.quantity));
      const stockOf = (id: string) => known.find((v) => v!.id === id)!.stock;
      const lowered = [...sums].some(([id, n]) => stockOf(id) !== undefined && n > stockOf(id)!);
      carts.set(key, { lines: [...sums].map(([variant, n]) => ({ variant, quantity: Math.min(n, stockOf(variant) ?? n) })).filter((l) => l.quantity > 0), cancelled: false, host: call.host });
      return { data: shown(key, lowered ? [{ type: "warning", content_type: "plain", code: "merchandise_not_enough_stock", content: "Only some items were added to your cart due to availability." }] : []) };
    }
    if (call.tool === "get_cart" || call.tool === "cancel_cart") {
      const key = /Cart\/(c\d+)/.exec(String(a.id))?.[1] ?? "";
      const cart = carts.get(key);
      if (!cart || cart.cancelled || (call.tool === "cancel_cart" && !a.meta?.["idempotency-key"])) return failed([{ type: "error", content_type: "plain", code: "cart_not_found", content: "The requested cart does not exist", severity: "unrecoverable" }], { continue_url: `https://${call.host}/` });
      if (call.tool === "cancel_cart") cart.cancelled = true;
      return { data: shown(key) };
    }
    return { data: { messages: [{ type: "error", code: "unknown_tool" }] }, isError: true };
  }

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const m = JSON.parse(init.body ?? "{}") as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    rpcs.push({ host: u.hostname, method: m.method });
    // Any other host is some other website.
    if (!stores.has(u.hostname) || u.pathname !== "/api/ucp/mcp") return new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } });
    const answer = (result: unknown) => respond({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return answer({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stand-in store", version: "1" } });
    if (m.method === "notifications/initialized") return respond({});
    if (m.method !== "tools/call") return respond({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
    const call: ToolCall = { host: u.hostname, tool: String(m.params?.name), args: (m.params?.arguments ?? {}) as ToolCall["args"] };
    calls.push(call);
    if (!call.args.meta?.["ucp-agent"]?.profile) return respond({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: "Discovery failed" } });
    const custom = opts.on?.(call);
    if (custom instanceof Response) return custom;
    const r = custom ? { data: custom } : tool(call);
    return answer({ structuredContent: r.data, content: [{ type: "text", text: JSON.stringify(r.data) }], ...(r.isError ? { isError: true } : {}) });
  };

  /** The calls made so far to `name`. */
  const to = (name: string) => calls.filter((c) => c.tool === name);
  return { fetch, calls, rpcs, to, carts, catalog, close: (host: string) => stores.delete(host) };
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
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeStore>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeStore({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "shopify-storefront", key: bizplugKey, kid: "bizplug-test" });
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
