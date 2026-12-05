/**
 * A stand-in for Shopify, answering with the documented shapes (https://shopify.dev/docs/api/admin-graphql, version
 * 2026-10; the client credentials grant, https://shopify.dev/docs/apps/build/dev-dashboard/get-api-access-tokens).
 * It reads the adapter's GraphQL operations by name (Scopes, Shop, Count, Menu, Basket, Calc, Create, Find, Draft,
 * Remove), checks what Shopify documents as required (a draft order's line items and their variants), and writes money
 * as Shopify's Decimal does ("21.4", trailing zeros dropped). Its tax is a stand-in's: a VAT included in the prices, or
 * two sales taxes added per line, rounded half up. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, minorDigits, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createShopifyOrders } from "../src/orders.ts";

export const NOW = Date.parse("2027-03-01T15:00:00Z"); // a Monday, 10:00 in New York
export const SHOP = "linen-and-co.myshopify.com";
export const CLIENT_ID = "3f1c0e7a9b2d4c6e8f0a1b2c3d4e5f60";
export const CLIENT_SECRET = "shpss_stand_in_client_secret_0123456789";
export const LEGACY_TOKEN = "shpat_stand_in_legacy_admin_token_0123";
export const BASE = "https://adapters.example";

export type Call = { op: string; variables: Record<string, any>; path: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

const P = (id: number) => `gid://shopify/Product/${id}`;
const V = (id: number) => `gid://shopify/ProductVariant/${id}`;
const C = (id: number) => `gid://shopify/Collection/${id}`;
const img = (n: string) => ({ image: { url: `https://cdn.shopify.example/s/files/${n}.jpg` } });

export function fixtures() {
  const jackets = { id: C(412), title: "Jackets", image: { url: "https://cdn.shopify.example/s/files/jackets.jpg" } };
  const bags = { id: C(413), title: "Bags", image: null };
  const variant = (id: number, price: string, opts: [string, string][], over: Record<string, unknown> = {}) => ({
    id: V(id), title: opts.map((o) => o[1]).join(" / ") || "Default Title", price, sku: `SKU-${id}`, availableForSale: true, inventoryQuantity: 10, inventoryPolicy: "DENY", inventoryItem: { tracked: true },
    selectedOptions: opts.length ? opts.map(([name, value]) => ({ name, value })) : [{ name: "Title", value: "Default Title" }], media: { nodes: [] }, ...over,
  });
  return {
    shop: { name: "Linen & Co", currencyCode: "USD", taxesIncluded: false, ianaTimezone: "America/New_York", url: "https://linen.example", billingAddress: { address1: "12 Mercer St", address2: null, city: "New York", zip: "10013", provinceCode: "NY", countryCodeV2: "US", phone: "+1 212 555 0100" } },
    scopes: ["read_products", "read_inventory", "write_draft_orders", "read_draft_orders", "read_orders"],
    products: [
      {
        id: P(8001), title: "Linen blazer", status: "ACTIVE", description: "Unlined, <b>washed</b> linen.", hasOnlyDefaultVariant: false, collections: { nodes: [jackets] }, media: { nodes: [img("blazer"), { image: null }, img("blazer-back")] },
        variants: [
          variant(44001, "129.00", [["Colour", "Black"], ["Size", "M"]], { inventoryQuantity: 3, media: { nodes: [img("blazer-black")] } }),
          variant(44002, "139.00", [["Colour", "Black"], ["Size", "L"]], { inventoryQuantity: 0, availableForSale: false }),
          variant(44003, "129.00", [["Colour", "Navy"], ["Size", "M"]], { inventoryQuantity: -2, inventoryPolicy: "CONTINUE" }),
        ],
      },
      { id: P(8002), title: "Canvas tote", status: "ACTIVE", description: "", hasOnlyDefaultVariant: true, collections: { nodes: [bags] }, media: { nodes: [img("tote")] }, variants: [variant(44010, "24.5", [], { inventoryItem: { tracked: false }, sku: "" })] },
      { id: P(8003), title: "Odd price", status: "ACTIVE", hasOnlyDefaultVariant: true, collections: { nodes: [] }, media: { nodes: [] }, variants: [variant(44020, "10.005", [])] },
      { id: P(8004), title: "Spring preview", status: "DRAFT", hasOnlyDefaultVariant: true, collections: { nodes: [jackets] }, media: { nodes: [] }, variants: [variant(44030, "99.00", [])] },
      { id: P(8005), title: "Linen socks", status: "ACTIVE", hasOnlyDefaultVariant: true, collections: { nodes: [] }, media: { nodes: [] }, variants: [variant(44040, "9", [], { inventoryQuantity: 5 })] },
    ] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

/** Minor units as Shopify writes a Decimal: "21.4", "129.0", "1500.0". */
export function decimal(minor: number, currency: string): string {
  const d = minorDigits(currency);
  const neg = minor < 0 ? "-" : "";
  const s = String(Math.abs(minor)).padStart(d + 1, "0");
  const whole = d ? s.slice(0, -d) : s;
  const frac = (d ? s.slice(-d) : "").replace(/0+$/, "");
  return `${neg}${whole}.${frac || "0"}`;
}
const toMinorText = (amount: string, currency: string) => {
  const d = minorDigits(currency);
  const [w, f = ""] = amount.split(".");
  return Number(w) * 10 ** d + Number((f + "0".repeat(d)).slice(0, d) || "0");
};
const halfUp = (num: number, den: number) => Math.floor((2 * num + den) / (2 * den));

type Fault = { status: number; times: number; match: (c: Call) => boolean; body?: unknown };

/** The stand-in. `state` is what it holds now (drafts it was sent); `calls` every request. */
export function fakeShopify(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = {
    ...f,
    drafts: new Map<number, any>(), // eslint-disable-line @typescript-eslint/no-explicit-any
    legacyTokens: new Set([LEGACY_TOKEN]),
    issued: new Set<string>(),
    clients: new Map([[CLIENT_ID, CLIENT_SECRET]]),
    /** VAT included at this rate (taxesIncluded), or these sales taxes added. */
    vat: 20,
    salesTaxes: [{ title: "NY State Tax", rate: 4 }, { title: "New York City Tax", rate: 4.5 }],
  };
  let nextDraft = 1001;
  const answer = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const money = (minor: number) => ({ shopMoney: { amount: decimal(minor, state.shop.currencyCode), currencyCode: state.shop.currencyCode } });
  const variants = () => state.products.flatMap((p) => p.variants.map((v: any) => ({ ...v, product: { id: p.id, title: p.title } }))); // eslint-disable-line @typescript-eslint/no-explicit-any
  const productNode = (p: any, variantsFirst = 25) => ({ __typename: "Product", ...p, variantsCount: { count: p.variants.length }, variants: { nodes: p.variants.slice(0, variantsFirst) } }); // eslint-disable-line @typescript-eslint/no-explicit-any

  /** A draft order's figures, as draftOrderCalculate gives them. */
  function calculate(input: any): { errors: { field: string[]; message: string }[]; calc?: any; lines?: any[] } { // eslint-disable-line @typescript-eslint/no-explicit-any
    const cur = state.shop.currencyCode;
    const items = input?.lineItems;
    if (!Array.isArray(items) || !items.length) return { errors: [{ field: ["lineItems"], message: "Add at least 1 product" }] };
    const lines: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const [i, l] of items.entries()) {
      const v = variants().find((x) => x.id === l.variantId);
      if (!v) return { errors: [{ field: ["lineItems", String(i), "variantId"], message: "Product variant does not exist" }] };
      if (!Number.isInteger(l.quantity) || l.quantity < 1) return { errors: [{ field: ["lineItems", String(i), "quantity"], message: "Quantity must be greater than 0" }] };
      lines.push({ variant: v, quantity: l.quantity, total: toMinorText(v.price, cur) * l.quantity, customAttributes: l.customAttributes ?? [] });
    }
    const sub = lines.reduce((s, l) => s + l.total, 0);
    const included = state.shop.taxesIncluded;
    const taxLines = included
      ? [{ title: "VAT", ratePercentage: state.vat, amount: lines.reduce((s, l) => s + halfUp(l.total * state.vat, 100 + state.vat), 0) }]
      : state.salesTaxes.map((t) => ({ title: t.title, ratePercentage: t.rate, amount: lines.reduce((s, l) => s + halfUp(l.total * t.rate * 100, 10_000), 0) }));
    const tax = taxLines.reduce((s, t) => s + t.amount, 0);
    const calc = {
      currencyCode: cur, taxesIncluded: included,
      subtotalPriceSet: money(sub), totalTaxSet: money(tax), totalDiscountsSet: money(0), totalShippingPriceSet: money(0), totalPriceSet: money(included ? sub : sub + tax),
      taxLines: taxLines.map((t) => ({ title: t.title, ratePercentage: t.ratePercentage, priceSet: money(t.amount) })),
    };
    return { errors: [], calc, lines };
  }

  function graphql(op: string, v: any): unknown { // eslint-disable-line @typescript-eslint/no-explicit-any
    switch (op) {
      case "Scopes":
        return { currentAppInstallation: { accessScopes: state.scopes.map((handle) => ({ handle })) } };
      case "Shop":
        return { shop: state.shop };
      case "Count":
        return { shop: { name: state.shop.name }, productsCount: { count: state.products.filter((p) => p.status === "ACTIVE").length, precision: "EXACT" } };
      case "Menu": {
        const terms = String(v.query ?? "").split(/\s+/).filter(Boolean);
        const rows = state.products.filter((p) =>
          terms.every((t) => {
            if (t === "status:active") return p.status === "ACTIVE";
            const col = /^collection_id:(\d+)$/.exec(t);
            if (col) return p.collections.nodes.some((c: { id: string }) => c.id === C(Number(col[1])));
            return `${p.title} ${p.description ?? ""}`.toLowerCase().includes(t.toLowerCase());
          }),
        ).sort((a, b) => String(a.title).localeCompare(String(b.title)));
        const start = v.after ? Number(v.after) : 0;
        const page = rows.slice(start, start + v.first);
        const end = start + page.length;
        return { products: { pageInfo: { hasNextPage: end < rows.length, endCursor: page.length ? String(end) : null }, nodes: page.map((p) => productNode(p)) } };
      }
      case "Basket":
        return {
          nodes: (v.ids as string[]).map((id) => {
            const p = state.products.find((x) => x.id === id);
            if (p) return { __typename: "Product", id: p.id, title: p.title, status: p.status, hasOnlyDefaultVariant: p.hasOnlyDefaultVariant, variants: { nodes: p.variants.slice(0, 2) } };
            const x = variants().find((y) => y.id === id);
            return x ? { __typename: "ProductVariant", ...x } : null;
          }),
        };
      case "Calc": {
        const r = calculate(v.input);
        return { draftOrderCalculate: { calculatedDraftOrder: r.calc ?? null, userErrors: r.errors } };
      }
      case "Create": {
        const r = calculate(v.input);
        if (r.errors.length) return { draftOrderCreate: { draftOrder: null, userErrors: r.errors } };
        if (v.input.email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(v.input.email)) return { draftOrderCreate: { draftOrder: null, userErrors: [{ field: ["email"], message: "Email is invalid" }] } };
        if (v.input.reserveInventoryUntil !== undefined && Number.isNaN(Date.parse(v.input.reserveInventoryUntil))) return { draftOrderCreate: { draftOrder: null, userErrors: [{ field: ["reserveInventoryUntil"], message: "Invalid DateTime" }] } };
        const id = nextDraft++;
        const draft = { id: `gid://shopify/DraftOrder/${id}`, name: `#D${id - 1000}`, status: "OPEN", updatedAt: new Date(now()).toISOString(), totalPriceSet: r.calc.totalPriceSet, input: v.input, tags: v.input.tags ?? [], order: null };
        state.drafts.set(id, draft);
        return { draftOrderCreate: { draftOrder: { id: draft.id, name: draft.name, status: draft.status, totalPriceSet: draft.totalPriceSet }, userErrors: [] } };
      }
      case "Find": {
        const tag = /^tag:"([^"]+)"$/.exec(String(v.query))?.[1];
        return { draftOrders: { nodes: [...state.drafts.values()].filter((d) => tag && d.tags.includes(tag)).slice(0, 5).map((d) => ({ id: d.id, name: d.name, status: d.status, tags: d.tags, totalPriceSet: d.totalPriceSet })) } };
      }
      case "Draft": {
        const d = state.drafts.get(Number(/(\d+)$/.exec(String(v.id))?.[1]));
        return { draftOrder: d ? { id: d.id, name: d.name, status: d.status, updatedAt: d.updatedAt, order: d.order } : null };
      }
      case "Remove": {
        const n = Number(/(\d+)$/.exec(String(v.input?.id))?.[1]);
        const d = state.drafts.get(n);
        if (!d) return { draftOrderDelete: { deletedId: null, userErrors: [{ field: ["id"], message: "Draft order does not exist" }] } };
        if (d.status === "COMPLETED") return { draftOrderDelete: { deletedId: null, userErrors: [{ field: ["id"], message: "Draft order has been completed" }] } };
        state.drafts.delete(n);
        return { draftOrderDelete: { deletedId: d.id, userErrors: [] } };
      }
    }
    return null;
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".myshopify.com")) throw new TypeError(`The stand-in for Shopify was asked for another address: ${url.origin}`);
    if (url.hostname !== SHOP) return answer(404, { errors: "Not Found" });
    if (url.pathname === "/admin/oauth/access_token" && init.method === "POST") {
      const form = new URLSearchParams(init.body ?? "");
      const call: Call = { op: "token", variables: {}, path: url.pathname };
      calls.push(call);
      const fault = faults.find((x) => x.times > 0 && x.match(call));
      if (fault) {
        fault.times--;
        if (fault.status === 0) throw new TypeError("network down");
        return answer(fault.status, fault.body ?? { error: "fault" });
      }
      if (form.get("grant_type") !== "client_credentials" || form.has("scope")) return answer(400, { error: "invalid_request" });
      if (state.clients.get(form.get("client_id") ?? "") !== form.get("client_secret")) return answer(400, { error: "invalid_client", error_description: "Client credentials are invalid" });
      const token = `stand-in-${randomBytes(8).toString("hex")}`;
      state.issued.add(token);
      return answer(200, { access_token: token, scope: state.scopes.join(","), expires_in: 86399 });
    }
    if (url.pathname !== "/admin/api/2026-10/graphql.json" || init.method !== "POST") return answer(404, { errors: "Not Found" });
    const body = JSON.parse(init.body ?? "{}");
    const op = /^(?:query|mutation) ([A-Za-z]+)/.exec(String(body.query))?.[1] ?? "?";
    const call: Call = { op, variables: body.variables ?? {}, path: url.pathname };
    calls.push(call);
    const auth = init.headers["x-shopify-access-token"] ?? "";
    if (!state.legacyTokens.has(auth) && !state.issued.has(auth)) return answer(401, { errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, fault.body ?? { errors: "fault" });
    }
    const data = graphql(op, call.variables);
    return data === null ? answer(200, { errors: [{ message: `Unknown operation ${op}`, extensions: { code: "undefinedField" } }] }) : answer(200, { data, extensions: { cost: { requestedQueryCost: 10 } } });
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails), with `body` when given. */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, body?: unknown) => faults.push({ status, times, match, body });
  return { fetch, state, calls, fail };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

export function env(over: Env = {}): Env {
  const keys = createCaller({ baseUrl: BASE, listing: "x", key: bizplugKey, kid: "bizplug-test" });
  return {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(keys.jwks),
    ...over,
  };
}

export const FIELDS = { shop_domain: SHOP, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, pickup_hours: "mon-sat 09:00-19:00", lead_minutes: "30" };

/** The adapter against a stand-in Shopify, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; shopify?: ReturnType<typeof fakeShopify> } = {}) {
  const time = opts.time ?? clock();
  const shopify = opts.shopify ?? fakeShopify({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createShopifyOrders(e, { store, now: time.now, fetch: shopify.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, shopify, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 917 555 0142" };
