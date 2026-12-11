/**
 * The client for a Shopify store's own MCP endpoint: the one file that is all about Shopify. Each method is one
 * question the adapter asks, sent with the kit's McpClient as a `tools/call`.
 *
 *   POST https://{store}/api/ucp/mcp          no sign-in: Shopify's lowest limits, shared with everybody who sends none
 *
 * Every call carries `meta["ucp-agent"].profile`, the address of this adapter's agent profile (src/app.ts serves one).
 * What the tools take and answer, as Shopify documents them and as its own demo store answered on 11 December 2026:
 *
 *   search_catalog   { catalog: { query?, context?, pagination: { cursor?, limit } } }
 *                    -> { products: [Product], pagination: { has_next_page, cursor? } }     at most 10 variants a product
 *   lookup_catalog   { catalog: { ids: [product or variant gid, at most 10], context? } }
 *                    -> { products: [Product with the variants asked], messages: [{ code: "not_found", content: gid }] }
 *   create_cart      { cart: { line_items: [{ quantity, item: { id: variant gid } }], context? } }
 *                    -> Cart                  (Shopify's page shows it inside `cart`; its demo store answers it bare)
 *                    a variant it will not sell: the tool reports an error (isError) with
 *                    messages: [{ code: "item_unavailable", path: "$.add_items[1]" }], and no cart is made
 *                    fewer in stock than asked: a cart with the lower quantity and a warning message
 *   get_cart         { id: cart gid } -> Cart         a cart that ended: an error, messages: [{ code: "cart_not_found" }]
 *   cancel_cart      { id: cart gid }, with meta["idempotency-key"]
 *
 *   Product  { id: "gid://shopify/Product/1", title, description: { html }, url, media: [{ type, url }],
 *              options: [{ name, values: [{ label }] }],
 *              variants: [{ id: "gid://shopify/ProductVariant/2", title, sku, price: { amount, currency },
 *                           availability: { available }, options: [{ name, label }], media }] }
 *   Cart     { id, currency, line_items: [{ item: { id, title, price }, quantity, totals }],
 *              totals: [{ type: subtotal | tax | duty | total | ..., amount }], messages: [], continue_url, expires_at }
 *
 * Amounts are whole numbers in the currency's minor unit. A variant says whether it can be bought, never how many
 * are left, and the catalog may call "available" what the cart then refuses (a subscription, a free gift): only the
 * cart says what can be bought. Pages: https://shopify.dev/docs/agents/catalog/storefront-catalog and
 * https://shopify.dev/docs/agents/carts-and-checkout/cart-mcp
 *
 * Everything a store answers is data: it is read field by field, and nothing in it is followed.
 */
import { randomUUID } from "node:crypto";
import { AdapterError, McpClient, McpToolError, getJson, setJson, type FetchLike, type Kv, type McpState } from "../../../kit/src/index.ts";

export const SYSTEM = "Shopify";
/** One page of a search answers every product with its description once for each variant: more than the kit's 1 MB. */
const MAX_BYTES = 6_000_000;
const STATE_MS = 3_600_000;
/** lookup_catalog takes at most this many ids. */
export const LOOKUP_IDS = 10;

export type Variant = { id: string; title: string; sku: string; price: number | null; currency: string; available: boolean; options: { name: string; label: string }[]; image: string | null };
export type Product = { id: string; title: string; description: string; images: string[]; choices: number; variants: Variant[] };
export type CartLine = { variant: string; quantity: number };
export type Cart = { id: string; currency: string; lines: (CartLine & { price: number | null })[]; subtotal: number | null; messages: number; url: string; expiresAt: number };

/** The store said no to this very request: nothing was made. `lines` are the positions it named, when it named any. */
export class Refused extends AdapterError {
  readonly lines: number[];
  readonly gone: boolean;
  constructor(lines: number[], gone = false) {
    super("unavailable", "The store did not take this basket.");
    this.lines = lines;
    this.gone = gone;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(record) : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const whole = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);

/** Shopify names things `gid://shopify/Product/123`; BizPlug's ids are the number. */
export const gid = (kind: "Product" | "ProductVariant", id: string) => `gid://shopify/${kind}/${id}`;
export const numberOf = (kind: "Product" | "ProductVariant", v: unknown) => new RegExp(`^gid://shopify/${kind}/(\\d{1,30})(?:\\?.*)?$`).exec(str(v))?.[1] ?? null;

const images = (media: unknown) => list(media).filter((m) => m.type === "image").map((m) => str(m.url)).filter(Boolean);

function variantOf(v: Record<string, unknown>): Variant | null {
  const id = numberOf("ProductVariant", v.id);
  if (!id) return null;
  const price = record(v.price) ? v.price : {};
  return {
    id,
    title: str(v.title),
    sku: str(v.sku),
    price: whole(price.amount),
    currency: str(price.currency),
    available: record(v.availability) && v.availability.available === true,
    options: list(v.options).map((o) => ({ name: str(o.name), label: str(o.label) })),
    image: images(v.media)[0] ?? null,
  };
}

function productOf(p: Record<string, unknown>): Product | null {
  const id = numberOf("Product", p.id);
  if (!id) return null;
  // How many variants the product's options allow: 1 is a product sold as it is.
  const choices = list(p.options).reduce((n, o) => n * Math.max(1, list(o.values).length), 1);
  return {
    id,
    title: str(p.title),
    description: record(p.description) ? str(p.description.html) || str(p.description.plain) : "",
    images: images(p.media),
    choices,
    variants: list(p.variants).map(variantOf).filter((v): v is Variant => v !== null),
  };
}

export type StoreDeps = { fetch: FetchLike; store: Kv; profile: string };

export class Storefront {
  private readonly meta: Record<string, unknown>;
  private readonly context: Record<string, unknown> | undefined;
  private client: Promise<McpClient> | undefined;
  private readonly deps: StoreDeps;
  private readonly domain: string;

  constructor(deps: StoreDeps, shop: { domain: string; country?: string }) {
    this.deps = deps;
    this.domain = shop.domain;
    this.meta = { "ucp-agent": { profile: deps.profile } };
    this.context = shop.country ? { address_country: shop.country } : undefined;
  }

  /** One client for this request; what an earlier one learned about the store's server is not asked again. */
  private open(): Promise<McpClient> {
    const kept = `mcp:${this.domain}`;
    this.client ??= getJson<McpState>(this.deps.store, kept)
      .catch(() => null)
      .then(
        (resume) =>
          new McpClient({
            url: `https://${this.domain}/api/ucp/mcp`,
            fetch: this.deps.fetch,
            system: SYSTEM,
            maxBytes: MAX_BYTES,
            ...(resume ? { resume } : {}),
            remember: (state) => setJson(this.deps.store, kept, state, STATE_MS),
          }),
      );
    return this.client;
  }

  private async ask(tool: string, args: Record<string, unknown>, write = false, meta: Record<string, unknown> = {}) {
    const mcp = await this.open();
    const { data } = await mcp.call(tool, { meta: { ...this.meta, ...meta }, ...args }, { write });
    if (!data) throw new AdapterError("upstream_unavailable", `${SYSTEM} answered ${tool} without its data.`);
    return data;
  }

  /** One page of the store's products, for `query` when given. */
  async search(query: string, cursor: string | null, limit: number): Promise<{ products: Product[]; next: string | null }> {
    const d = await this.ask("search_catalog", { catalog: { ...(query ? { query } : {}), ...(this.context ? { context: this.context } : {}), pagination: { limit, ...(cursor ? { cursor } : {}) } } });
    const page = record(d.pagination) ? d.pagination : {};
    const next = page.has_next_page === true ? str(page.cursor) : "";
    return { products: list(d.products).map(productOf).filter((p): p is Product => p !== null), next: next || null };
  }

  /** The products of these product or variant gids as the store has them now; one it does not know is left out. */
  async lookup(ids: string[]): Promise<Product[]> {
    const pages: string[][] = [];
    for (let i = 0; i < ids.length; i += LOOKUP_IDS) pages.push(ids.slice(i, i + LOOKUP_IDS));
    const found = await Promise.all(pages.map((page) => this.ask("lookup_catalog", { catalog: { ids: page, ...(this.context ? { context: this.context } : {}) } })));
    // A product asked by two of its variants may come once for each: its variants are put together.
    const byId = new Map<string, Product>();
    for (const p of found.flatMap((d) => list(d.products).map(productOf))) {
      if (!p) continue;
      const before = byId.get(p.id);
      if (!before) byId.set(p.id, p);
      else for (const v of p.variants) if (!before.variants.some((x) => x.id === v.id)) before.variants.push(v);
    }
    return [...byId.values()];
  }

  /** What the store answered as a cart, read field by field. */
  private cart(d: Record<string, unknown>): Cart {
    const c = record(d.cart) ? d.cart : d;
    const id = str(c.id);
    const url = str(c.continue_url);
    if (!id || !url) throw new AdapterError("upstream_unavailable", `${SYSTEM} answered a cart without its address.`);
    const expires = Date.parse(str(c.expires_at));
    return {
      id,
      currency: str(c.currency),
      lines: list(c.line_items).map((l) => {
        const item = record(l.item) ? l.item : {};
        return { variant: numberOf("ProductVariant", item.id) ?? "", quantity: whole(l.quantity) ?? 0, price: whole(item.price) };
      }),
      subtotal: whole(list(c.totals).find((t) => t.type === "subtotal")?.amount),
      messages: list(c.messages).length,
      url,
      expiresAt: Number.isNaN(expires) ? 0 : expires,
    };
  }

  /** The tool ran and reported an error: the store made or found nothing, and says which lines, or that the cart ended. */
  private refused(e: unknown): unknown {
    if (!(e instanceof McpToolError)) return e;
    const d = e.data ?? {};
    const messages = [...list(d.messages), ...list(record(d.cart) ? d.cart.messages : [])];
    const lines = messages.map((m) => /^\$\.(?:add_items|line_items)\[(\d{1,3})\]/.exec(str(m.path))?.[1]).filter((n): n is string => n !== undefined).map(Number);
    return new Refused([...new Set(lines)], messages.some((m) => m.code === "cart_not_found" || m.code === "not_found"));
  }

  /**
   * A cart on the store with these variants: what it will really sell, at its own prices, and the address where the
   * customer goes on. Nobody pays for a cart, and one nobody opens ends by itself.
   */
  async createCart(lines: CartLine[]): Promise<Cart> {
    try {
      return this.cart(await this.ask("create_cart", { cart: { line_items: lines.map((l) => ({ quantity: l.quantity, item: { id: gid("ProductVariant", l.variant) } })), ...(this.context ? { context: this.context } : {}) } }));
    } catch (e) {
      throw this.refused(e);
    }
  }

  /** The cart as the store has it now. `Refused` with `gone` when it ended. */
  async getCart(id: string): Promise<Cart> {
    try {
      return this.cart(await this.ask("get_cart", { id }));
    } catch (e) {
      throw this.refused(e);
    }
  }

  /** Takes a cart back. Best effort: a cart nobody opens ends by itself. */
  async cancelCart(id: string): Promise<void> {
    await this.ask("cancel_cart", { id }, true, { "idempotency-key": randomUUID() });
  }
}
