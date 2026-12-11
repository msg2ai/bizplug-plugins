/**
 * The order/1 adapter for a Shopify store's own MCP endpoint (DRAFT contract: the kit's contracts/order-1.md).
 *
 * A business connects with its store's address and nothing else: no app, no key. The adapter asks the store's
 * `https://{store}/api/ucp/mcp` what any shopping assistant may ask it (src/system.ts), and nothing is paid here:
 *
 *   menu    the store's products with their variants (size, colour), SKU, photo and whether each can be bought;
 *           `?q=` asks the store's own search; a catalog of more than 500 products says `truncated`
 *   quote   every line read again from the store, then put in a cart on it: only the cart says what the store will
 *           really sell, how many, and at what price. The cart's own items total is signed, before whatever the store
 *           adds at its checkout (delivery, and tax where its prices leave it out)
 *   order   partner_link only: the quoted cart is read again, checked against the signed total, and the customer is
 *           sent to the store's own checkout to choose delivery and pay
 *
 * Nothing needs a database: a connection travels sealed in its token, a quote in its signed offer. No customer detail
 * is sent to the store; the customer types it on the store's checkout.
 */
import {
  AdapterError,
  MENU_ID,
  bad,
  cap,
  contractOffers,
  createKit,
  createOrderApp,
  json,
  placeOnce,
  plain,
  priceable,
  readBasket,
  readMethod,
  validZone,
  type AdapterModule,
  type Basket,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { PROFILE_PATH, loadConfig } from "./config.ts";
import { Refused, Storefront, gid, type Cart, type CartLine, type Product, type Variant } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  /** The store's host name, as its customers type it or its myshopify.com one. */
  domain: string;
  name: string;
  timezone: string;
  /** The currency the store answered its prices in when it was connected. */
  currency: string;
  /** Whether the store's prices already hold its tax, as the business said. */
  taxIncluded: boolean;
  /** Where the store's customers are, for its prices and what it sells there, when given. */
  country?: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The one way an order is finished: on the store's own checkout. */
const METHODS = ["partner_link"];
const OFFER_MS = 10 * 60_000;
/** How long the link to the store's checkout works. */
const LINK_MS = 24 * 3600_000;
/** 4 pages of 125: the 500 items a menu may answer. */
const PAGE = 125;
const MAX_PAGES = 4;
const MAX_ITEMS = 500;
const NUMBER = /^\d{1,30}$/;
const HOST = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** What an agent profile must say to be given the tools this adapter calls (Shopify's "Agent profiles" page). */
const PROFILE = {
  ucp: {
    version: "2026-08-25",
    capabilities: Object.fromEntries(["dev.ucp.shopping.catalog.search", "dev.ucp.shopping.catalog.lookup", "dev.ucp.shopping.cart"].map((c) => [c, [{ version: "2026-08-25" }]])),
  },
};

const https = (v: unknown) => (typeof v === "string" && /^https:\/\/[^\s@]+$/.test(v) && v.length <= 500 ? v : null);

type Problem = { line: number; item: string; reason: string; stock?: number };
type Line = { item: string; variant?: string; name: string; options: never[]; quantity: number; unit_price: number; total: number };

/** How many of each variant, over every line that names it. */
function quantities(lines: CartLine[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.variant, (m.get(l.variant) ?? 0) + l.quantity);
  return m;
}

/** A product sold as it is: one variant, which Shopify names "Default Title". */
const single = (p: Product) => p.choices <= 1 && p.variants.length === 1;

function variantItem(v: Variant, currency: string) {
  const attributes = v.options.map((o) => ({ name: plain(o.name, 60), value: plain(o.label, 60) })).filter((a) => a.name && a.value).slice(0, 5);
  const image = https(v.image);
  return {
    id: v.id,
    name: plain(v.title, 120) || "Variant",
    price: v.currency === currency ? v.price : null,
    available: v.available,
    ...(v.sku ? { sku: plain(v.sku, 64) } : {}),
    ...(image ? { image_url: image } : {}),
    ...(attributes.length ? { attributes } : {}),
  };
}

/** One product as a menu item (contract §5), or null when it cannot be shown. A price in another currency is no price. */
function itemOf(p: Product, currency: string) {
  const name = plain(p.title, 120);
  if (!name || !p.variants.length) return null;
  const description = plain(p.description, 1000);
  const base = { id: p.id, name, ...(description ? { description } : {}), category_ids: [], image_urls: p.images.map(https).filter((u): u is string => u !== null).slice(0, 5), option_groups: [] };
  if (single(p)) {
    const v = p.variants[0];
    return { ...base, price: v.currency === currency ? v.price : null, available: v.available, ...(v.sku ? { sku: plain(v.sku, 64) } : {}) };
  }
  const variants = p.variants.map((v) => variantItem(v, currency));
  const prices = variants.map((v) => v.price).filter((x): x is number => x !== null);
  // Sold only as one of its variants: the item's price is the lowest ("from").
  return { ...base, price: prices.length ? Math.min(...prices) : null, available: variants.some((v) => v.available), variant_required: true, variants };
}

/**
 * A basket checked against the products as the store has them now: each line a product it sells, the variant it
 * needs, one that can be bought, and a price in the store's currency. Add-ons are not something a store has.
 */
function checkBasket(products: Product[], basket: Basket, currency: string): { lines: Line[]; variants: string[] } | { problems: Problem[] } {
  const problems: Problem[] = [];
  const lines: Line[] = [];
  const variants: string[] = [];
  basket.items.forEach((l, at) => {
    const no = (reason: string) => void problems.push({ line: at, item: l.item, reason });
    const p = products.find((x) => x.id === l.item);
    if (!p) return no("unknown_item");
    if (l.options.length) return no("unknown_option");
    let v: Variant | undefined;
    if (l.variant) v = p.variants.find((x) => x.id === l.variant);
    else if (p.choices > 1) return no("variant_required");
    else v = p.variants[0];
    if (!v) return no(l.variant ? "unknown_option" : "unknown_item");
    if (!v.available) return no("sold_out");
    if (v.price === null || v.currency !== currency) return no("no_price");
    const title = plain(p.title, 120);
    const name = cap(l.variant ? `${title} (${plain(v.title, 60)})` : title, 200);
    lines.push({ item: l.item, ...(l.variant ? { variant: l.variant } : {}), name, options: [], quantity: l.quantity, unit_price: v.price, total: v.price * l.quantity });
    variants.push(v.id);
  });
  return problems.length ? { problems } : { lines, variants };
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "order_offer");
  const shop = (conn: { domain: string; country?: string }) => new Storefront({ fetch: kit.fetch, store: kit.store, profile: cfg.profile }, conn);
  const label = (c: { name: string; domain: string }) => cap(`Shopify store: ${c.name || c.domain}`, 120);

  /** The currency of the first price the store answers, or null when it shows no product with one. */
  async function currencyOf(conn: { domain: string; country?: string }): Promise<string | null> {
    const { products } = await shop(conn).search("", null, 5);
    return products.flatMap((p) => p.variants).find((v) => v.price !== null && v.currency)?.currency ?? null;
  }

  /** order/1 §2 (stay/1 §10 `fields`): the store's address, asked for its products before a token is made. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    // "https://Your-Store.com/collections" is the store your-store.com. Only a host name is ever called.
    const domain = text("store").toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
    if (!HOST.test(domain) || /^[\d.]+$/.test(domain)) throw bad("store must be your store's address, such as your-store.com or your-store.myshopify.com.");
    const timezone = text("timezone");
    if (!validZone(timezone)) throw bad("timezone must be a time zone name such as Europe/Lisbon or America/New_York.");
    const country = text("country").toUpperCase();
    if (country && !/^[A-Z]{2}$/.test(country)) throw bad("country must be a two-letter country code such as US or PT.");
    const tax = text("prices_include_tax").toLowerCase();
    if (tax && !["yes", "no"].includes(tax)) throw bad("prices_include_tax must be yes or no.");
    const name = plain(text("name"), 80);
    const where = { domain, ...(country ? { country } : {}) };
    let currency: string | null;
    try {
      currency = await currencyOf(where);
    } catch (e) {
      // Whatever went wrong on the way, the business reads one thing it can act on.
      if (e instanceof AdapterError) throw bad(`${domain} did not answer as a Shopify store does. Check the address, and that the store is open to customers.`);
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!currency) throw bad("This store shows no product with a price.");
    if (!priceable(currency)) throw bad(`This store's prices are in ${plain(currency, 10)}, which cannot be passed on safely.`);
    const conn: Connected = { id: kit.tokens.newId(), ...where, name, timezone, currency, taxIncluded: tax === "yes" };
    return json(200, { connection_token: kit.tokens.issue(conn), label: label(conn) });
  }

  /** §1: the Test button. It asks the store, so one that closed or changed its currency shows here. */
  async function status(conn: Connected) {
    const currency = await currencyOf(conn);
    if (currency !== conn.currency) throw new AdapterError("upstream_unavailable", "The store no longer answers prices in the currency it was connected with; connect it again.");
    return json(200, { ok: true, label: label(conn), billing: { state: "free" } });
  }

  /** §4: who the business is and how an order is finished. A store's MCP endpoint says nothing of its address or hours. */
  async function location(conn: Connected) {
    return json(200, { id: conn.domain, name: conn.name || conn.domain, currency: conn.currency, timezone: conn.timezone, fulfilment: ["pickup", "delivery"], methods: METHODS, lead_minutes: 0 });
  }

  /** §5: the catalog, or what the store's own search finds for `q`; at most 500 items. */
  async function menu(conn: Connected, url: URL) {
    const q = (url.searchParams.get("q") ?? "").trim();
    if (q.length > 100) throw bad("q is longer than 100 characters.");
    // The endpoint answers no collections: there is no category to ask for.
    if ((url.searchParams.get("category") ?? "").trim()) throw bad("This store's menu has no categories.");
    const s = shop(conn);
    const items = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let more = true;
    for (let read = 0; more && read < MAX_PAGES && items.length < MAX_ITEMS; read++) {
      const r: { products: Product[]; next: string | null } = await s.search(q, cursor, PAGE);
      for (const p of r.products) {
        const item = seen.has(p.id) || !MENU_ID.test(p.id) ? null : itemOf(p, conn.currency);
        if (item) items.push(item);
        seen.add(p.id);
      }
      cursor = r.next;
      more = cursor !== null;
    }
    const truncated = more || items.length > MAX_ITEMS;
    return json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: conn.taxIncluded, categories: [], items: items.slice(0, MAX_ITEMS), ...(truncated ? { truncated: true } : {}) });
  }

  /** §6: the items' price for one basket, as the store's own cart gives it, signed. */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, kit.now());
    // Shopify's ids are numbers: anything else is nothing this store sells.
    const strange = basket.items.flatMap((l, line) => (!NUMBER.test(l.item) ? [{ line, item: l.item, reason: "unknown_item" }] : l.variant !== undefined && !NUMBER.test(l.variant) ? [{ line, item: l.item, reason: "unknown_option" }] : []));
    if (strange.length) return json(200, { state: "unavailable", problems: strange });
    // Each line's product, and its variant when it names one: an unknown variant is then told apart from an unknown product.
    const ids = [...new Set(basket.items.flatMap((l) => [gid("Product", l.item), ...(l.variant ? [gid("ProductVariant", l.variant)] : [])]))];
    const s = shop(conn);
    const checked = checkBasket(await s.lookup(ids), basket, conn.currency);
    const unavailable = (problems: Problem[]) => json(200, { state: "unavailable", problems });
    if ("problems" in checked) return unavailable(checked.problems);
    // The catalog may call available what the cart refuses: the cart decides, and its prices are the ones signed.
    const wanted = basket.items.map((l, i) => ({ variant: checked.variants[i], quantity: l.quantity }));
    let cart: Cart;
    try {
      cart = await s.createCart(wanted);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      const named = e.lines.filter((n) => n < basket.items.length);
      // A refusal that names no line is about the whole basket: every line is said, so the assistant asks again.
      return unavailable((named.length ? named : basket.items.map((_, n) => n)).sort((a, b) => a - b).map((line) => ({ line, item: basket.items[line].item, reason: "sold_out" })));
    }
    const got = quantities(cart.lines);
    const short = [...quantities(wanted)].filter(([v, n]) => (got.get(v) ?? 0) < n);
    if (short.length) {
      await s.cancelCart(cart.id).catch(() => undefined);
      return unavailable(basket.items.flatMap((l, line) => (short.some(([v]) => v === wanted[line].variant) ? [{ line, item: l.item, reason: got.get(wanted[line].variant) ? "insufficient_stock" : "sold_out", ...(got.get(wanted[line].variant) ? { stock: got.get(wanted[line].variant) } : {}) }] : [])));
    }
    // Each line at the cart's own price for it. A total that is not the sum of them (a discount the store applies) is
    // nothing this adapter can state exactly.
    const lines = checked.lines.map((l, i) => {
      const unit = cart.lines.find((x) => x.variant === wanted[i].variant)?.price ?? null;
      return unit === null ? null : { ...l, unit_price: unit, total: unit * l.quantity };
    });
    const subtotal = lines.reduce((sum, l) => sum + (l?.total ?? 0), 0);
    if (lines.some((l) => l === null) || cart.currency !== conn.currency || cart.subtotal !== subtotal || got.size !== quantities(wanted).size || !checkoutOf(conn, cart.url)) {
      await s.cancelCart(cart.id).catch(() => undefined);
      return json(200, { state: "unknown", reason: "The store prices this basket in a way that cannot be stated exactly here." });
    }
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines,
      // The items, exactly. Delivery, and tax where the store's prices leave it out, are added on the store's checkout.
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: conn.taxIncluded, subtotal, charges: [], discounts: [], taxes: [], total: subtotal },
      fulfilment: basket.fulfilment,
      ordering: { methods: METHODS },
      // The cart this price is of, so /v1/order hands on exactly what was priced.
      cart: { id: cart.id, lines: wanted },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** The store's checkout may be on the address the business gave, or on the store's own myshopify.com one. */
  const checkoutOf = (conn: Connected, address: string): string | null => {
    const u = https(address) ? new URL(address) : null;
    return u && !u.port && !u.username && (u.hostname === conn.domain || u.hostname === `www.${conn.domain}` || u.hostname.endsWith(".myshopify.com")) ? u.toString() : null;
  };

  /** §7: reads the cart of a signed quote again and answers the way to its checkout, once. */
  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, key } = offers.read(conn, body.offer);
    const basket = readBasket(body, kit.now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const price = offer.price as { total: number; currency: string };
    const quoted = offer.cart as { id?: unknown; lines?: unknown } | undefined;
    const cartId = typeof quoted?.id === "string" ? quoted.id : "";
    const wanted = Array.isArray(quoted?.lines) ? (quoted.lines as CartLine[]) : [];
    if (!cartId || wanted.length !== basket.items.length) throw bad("The quote does not name its cart.");
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        let cart: Cart;
        try {
          cart = await shop(conn).getCart(cartId);
        } catch (e) {
          if (e instanceof Refused) throw new AdapterError("unavailable", "The store no longer holds this basket; ask for a new quote.");
          throw e;
        }
        // The signed total is what the customer was told: a cart the store now fills or prices otherwise is not handed on.
        const asked = quantities(wanted);
        const got = quantities(cart.lines);
        const same = asked.size === got.size && [...asked].every(([v, n]) => got.get(v) === n);
        if (!same || cart.currency !== price.currency || cart.subtotal !== price.total) throw new AdapterError("unavailable", "The store's prices or stock changed since the quote; ask for a new one.");
        const link = checkoutOf(conn, cart.url);
        if (!link) throw new AdapterError("upstream_unavailable", "The store answered a checkout address this adapter does not open.");
        const until = Math.min(kit.now() + LINK_MS, cart.expiresAt > kit.now() ? cart.expiresAt : Infinity);
        // The customer is sent through this adapter's own address, which forwards only to what is sealed in the link.
        return { state: "redirect", url: kit.links.mint(conn, link, until) };
      },
    });
    return json(200, answer);
  }

  /** The agent profile every request to a store names: what this adapter may be given, and nothing about a business. */
  async function pages(_req: Request, _url: URL, path: string) {
    return path === PROFILE_PATH ? json(200, PROFILE, { "cache-control": "public, max-age=3600" }) : null;
  }

  const handle = createOrderApp<Connection>(kit, { connect, status, location, menu, quote, order, pages });
  return { handle, cfg, kit, contract: "order/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "shopify-storefront", create: (env, deps) => createAdapter(env, deps) };
