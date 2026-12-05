/**
 * WooCommerce's products, variations and categories as an order/1 menu (contracts/order-1.md §5), the store's tax
 * settings, and a basket checked against the products as WooCommerce has them now.
 *
 *   item          a published simple or variable product not hidden from the catalog (grouped products are only a
 *                 list of others, external ones are sold elsewhere: both left out)
 *   variant       a variable product's published variation, with `attributes` from its attribute options; one with an
 *                 "any" attribute (the customer would choose its value at checkout) is left out
 *   price         `price`, the current price as text (the sale price while on sale), in minor units exactly
 *   available     `purchasable` and not `outofstock`; `stock` the stock quantity, only when WooCommerce manages it
 *                 and takes no backorders
 *   tax_rate      the item's tax class rate at the store's address, when there is exactly one
 */
import { toMinor, type Basket } from "../../../kit/src/index.ts";
import { basketTaxes, ratesFor, type Applied, type Base, type TaxLine, type WooRate } from "./tax.ts";
import type { WCategory, WProduct, WSetting, WVariation } from "./woo.ts";

export const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;

const text = (v: unknown, max: number) =>
  typeof v === "string"
    ? v
        .replace(/<\/?[a-zA-Z][^<>]*>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&#8217;|&rsquo;/g, "’")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .replace(/ ([,.;:!?])/g, "$1")
        .trim()
        .slice(0, max)
    : "";
const https = (v: unknown) => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

/** The store's settings that price a basket (WooCommerce > Settings > General and Tax), and its tax rates. */
export type Store = {
  currency: string;
  calcTaxes: boolean;
  pricesIncludeTax: boolean;
  roundAtSubtotal: boolean;
  /** The store's address (General > Store Address): where an order is picked up and, for a pickup, taxed. */
  base: Base & { line1: string; line2: string };
  rates: WooRate[];
};

export function storeOf(general: WSetting[], tax: WSetting[], rates: WooRate[]): Store {
  const g = (id: string) => String(general.find((s) => s.id === id)?.value ?? "").trim();
  const t = (id: string) => String(tax.find((s) => s.id === id)?.value ?? "").trim();
  const [country, state = ""] = g("woocommerce_default_country").split(":");
  return {
    currency: g("woocommerce_currency").toUpperCase(),
    calcTaxes: g("woocommerce_calc_taxes") === "yes",
    pricesIncludeTax: t("woocommerce_prices_include_tax") === "yes",
    roundAtSubtotal: t("woocommerce_tax_round_at_subtotal") === "yes",
    base: { country: country.toUpperCase(), state: state.toUpperCase(), postcode: g("woocommerce_store_postcode"), city: g("woocommerce_store_city"), line1: g("woocommerce_store_address"), line2: g("woocommerce_store_address_2") },
    rates,
  };
}

/** The tax rates for an item at the store's address: none when it is not taxed; null when they cannot be worked out. */
export function itemRates(store: Store, taxStatus: unknown, taxClass: unknown): Applied[] | null {
  if (!store.calcTaxes || taxStatus !== "taxable") return [];
  return ratesFor(store.rates, store.base, typeof taxClass === "string" ? taxClass : "");
}

/** The quantity that can be ordered, when WooCommerce manages the stock and takes no backorders; null otherwise. */
export function stockOf(v: { manage_stock?: boolean | "parent"; stock_quantity?: number | null; backorders?: string }, parent?: WProduct): number | null {
  const own = v.manage_stock === "parent" ? parent : v;
  if (!own || own.manage_stock !== true || own.backorders !== "no" || !Number.isInteger(own.stock_quantity)) return null;
  return Math.max(0, own.stock_quantity as number);
}

const onSale = (v: { purchasable?: boolean; stock_status?: string; status?: string }) => v.purchasable !== false && v.stock_status !== "outofstock" && (v.status === undefined || v.status === "publish");
/** A variation whose attributes are all chosen ("any" ones have an empty option). */
const complete = (v: WVariation) => (v.attributes ?? []).every((a) => text(a.option, 60));
export const variationName = (v: WVariation) => text((v.attributes ?? []).map((a) => a.option).filter(Boolean).join(" / "), 120) || `#${v.id}`;

export type MenuVariant = { id: string; name: string; price: number | null; available: boolean; stock?: number; sku?: string; image_url?: string; attributes?: { name: string; value: string }[] };
export type MenuItem = {
  id: string;
  name: string;
  description?: string;
  category_ids: string[];
  price: number | null;
  tax_rate?: number;
  image_urls: string[];
  available: boolean;
  stock?: number;
  sku?: string;
  variant_required?: true;
  variants?: MenuVariant[];
  option_groups: [];
};

/** A product shown in the catalog: published, simple or variable, not hidden. */
export const listed = (p: WProduct) => (p.type === "simple" || p.type === "variable") && p.status === "publish" && p.catalog_visibility !== "hidden" && Number.isInteger(p.id) && Boolean(text(p.name, 120));

function variantOf(v: WVariation, parent: WProduct, currency: string): MenuVariant | null {
  if (!Number.isInteger(v.id) || !complete(v) || (v.status && v.status !== "publish")) return null;
  const stock = stockOf(v, parent);
  const sku = text(v.sku, 64);
  const image = https(v.image?.src);
  const attributes = (v.attributes ?? []).map((a) => ({ name: text(a.name, 60), value: text(a.option, 60) })).filter((a) => a.name && a.value).slice(0, 5);
  return { id: String(v.id), name: variationName(v), price: v.price ? toMinor(v.price, currency) : null, available: onSale(v) && stock !== 0, ...(stock !== null ? { stock } : {}), ...(sku ? { sku } : {}), ...(image ? { image_url: image } : {}), ...(attributes.length ? { attributes } : {}) };
}

export function itemOf(p: WProduct, variations: WVariation[], store: Store): MenuItem | null {
  if (!listed(p)) return null;
  const description = text(p.short_description, 1000) || text(p.description, 1000);
  const rates = itemRates(store, p.tax_status, p.tax_class);
  const sku = text(p.sku, 64);
  const base = {
    id: String(p.id),
    name: text(p.name, 120),
    ...(description ? { description } : {}),
    category_ids: (p.categories ?? []).filter((c) => Number.isInteger(c.id)).map((c) => String(c.id)),
    ...(rates && rates.length === 1 ? { tax_rate: rates[0].rate } : {}),
    image_urls: [...new Set((p.images ?? []).map((i) => https(i.src)).filter((x): x is string => Boolean(x)))].slice(0, 5),
    option_groups: [] as [],
  };
  if (p.type === "simple") {
    const stock = stockOf(p);
    return { ...base, price: p.price ? toMinor(p.price, store.currency) : null, available: onSale(p) && stock !== 0, ...(stock !== null ? { stock } : {}), ...(sku ? { sku } : {}) };
  }
  const variants = variations.map((v) => variantOf(v, p, store.currency)).filter((v): v is MenuVariant => Boolean(v));
  if (!variants.length) return null;
  const priced = variants.map((v) => v.price).filter((x): x is number => x !== null);
  return { ...base, price: priced.length ? Math.min(...priced) : null, available: onSale(p) && variants.some((v) => v.available), ...(sku ? { sku } : {}), variant_required: true, variants };
}

export function menuOf(products: { product: WProduct; variations: WVariation[] }[], categories: WCategory[], store: Store) {
  const items = products.map((x) => itemOf(x.product, x.variations, store)).filter((i): i is MenuItem => Boolean(i)).slice(0, MAX_ITEMS);
  const used = new Set(items.flatMap((i) => i.category_ids));
  const named = new Map(categories.map((c) => [String(c.id), c]));
  // A category the list did not include (more than 100) is still named from the product.
  for (const { product } of products) for (const c of product.categories ?? []) if (!named.has(String(c.id))) named.set(String(c.id), { id: c.id, name: c.name });
  const cats = [...used]
    .map((id) => named.get(id))
    .filter((c): c is WCategory => Boolean(c))
    .map((c) => ({ id: String(c.id), name: text(c.name, 120) || "Category", ...(https(c.image?.src) ? { image_url: https(c.image?.src)! } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_CATEGORIES);
  return { categories: cats, items };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "sold_out" | "no_price" | "variant_required" | "insufficient_stock"; stock?: number };
export type Line = { item: string; variant?: string; name: string; options: []; quantity: number; unit_price: number; total: number; tax_rate?: number; productId: number; variationId?: number; rates: Applied[] };

/**
 * A basket checked against the products and variations as WooCommerce answers them now: each line a listed product,
 * a variation of it when it is variable (and none when it is simple), on sale, in stock for the quantity asked
 * (counted over every line of it), with an exact price and tax rates that can be worked out.
 */
export function checkBasket(products: Map<string, WProduct | null>, variations: Map<string, WVariation | null>, basket: Basket, store: Store): { ok: true; lines: Line[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const problems: Problem[] = [];
  const chosen: { line: number; item: string; p: WProduct; v?: WVariation; quantity: number; stock: number | null; stockKey: string; unit: number; rates: Applied[] }[] = [];
  basket.items.forEach((l, line) => {
    const no = (reason: Problem["reason"]) => void problems.push({ line, item: l.item, reason });
    const p = products.get(l.item);
    if (!p || !listed(p)) return no("unknown_item");
    if (l.options.length) return no("unknown_option");
    let v: WVariation | undefined;
    if (p.type === "variable") {
      if (!l.variant) return no("variant_required");
      v = variations.get(`${l.item}/${l.variant}`) ?? undefined;
      if (!v || !(p.variations ?? []).includes(v.id) || !complete(v) || (v.status && v.status !== "publish")) return no("unknown_option");
    } else if (l.variant) return no("unknown_option");
    const thing = v ?? p;
    const stock = v ? stockOf(v, p) : stockOf(p);
    if (!onSale(p) || !onSale(thing) || stock === 0) return no("sold_out");
    const unit = thing.price ? toMinor(thing.price, store.currency) : null;
    // A variation's tax class "parent" is the product's.
    const taxClass = v && v.tax_class !== "parent" ? v.tax_class : p.tax_class;
    const rates = itemRates(store, v?.tax_status ?? p.tax_status, taxClass);
    if (unit === null || unit < 0 || rates === null) return no("no_price");
    // A variation that shares its product's stock counts against the product's.
    const stockKey = v && v.manage_stock !== "parent" ? `v${v.id}` : `p${p.id}`;
    chosen.push({ line, item: l.item, p, v, quantity: l.quantity, stock, stockKey, unit, rates });
  });
  const asked = new Map<string, number>();
  for (const c of chosen) asked.set(c.stockKey, (asked.get(c.stockKey) ?? 0) + c.quantity);
  for (const c of chosen) if (c.stock !== null && (asked.get(c.stockKey) ?? 0) > c.stock) problems.push({ line: c.line, item: c.item, reason: "insufficient_stock", stock: c.stock });
  if (problems.length) return { ok: false, problems: problems.sort((a, b) => a.line - b.line) };
  const lines = chosen.map(
    (c): Line => ({
      item: c.item,
      ...(c.v ? { variant: String(c.v.id) } : {}),
      name: c.v ? text(`${text(c.p.name, 120)} (${variationName(c.v)})`, 200) : text(c.p.name, 120),
      options: [],
      quantity: c.quantity,
      unit_price: c.unit,
      total: c.unit * c.quantity,
      ...(c.rates.length === 1 ? { tax_rate: c.rates[0].rate } : {}),
      productId: c.p.id,
      ...(c.v ? { variationId: c.v.id } : {}),
      rates: c.rates,
    }),
  );
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}

/** The offer's price: the store's prices, with its tax included or added as it is set up. */
export function priceOf(store: Store, lines: Line[], subtotal: number) {
  const included = !store.calcTaxes || store.pricesIncludeTax;
  const taxes: TaxLine[] = store.calcTaxes ? basketTaxes(lines.map((l) => ({ total: l.total, rates: l.rates })), store.pricesIncludeTax, store.roundAtSubtotal) : [];
  const added = included ? 0 : taxes.reduce((s, t) => s + t.amount, 0);
  return {
    currency: store.currency,
    minor_unit: true,
    exact: true,
    tax_included: included,
    subtotal,
    charges: [],
    discounts: [],
    taxes: taxes.map(({ id: _id, ...t }) => ({ ...t, included })),
    total: subtotal + added,
  };
}
