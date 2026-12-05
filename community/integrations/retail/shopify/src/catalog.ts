/**
 * Shopify's products, variants and collections as an order/1 menu (contracts/order-1.md §5), and a basket checked
 * against the products as Shopify has them now.
 *
 *   item          an active product; its id is the product's number (gid://shopify/Product/<id>)
 *   variant       a product's variant (size, colour...), with `attributes` from its selected options; a product with
 *                 only Shopify's "Default Title" variant is an item without variants, sold as that variant
 *   price         the variant's `price`, a decimal in the shop's currency, in minor units exactly (never rounded)
 *   available     `availableForSale`; `stock` the inventory quantity, only when Shopify tracks it and does not sell
 *                 beyond it (inventoryPolicy DENY)
 *   categories    the product's collections (the first three)
 *
 * Shopify has no add-on options of its own (they are apps), so `option_groups` is always empty, and no allergens.
 */
import { toMinor, type Basket } from "../../../kit/src/index.ts";
import { numericId, type SProduct, type SVariant } from "./shopify.ts";

export const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
export const https = (v: unknown) => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};
const images = (m: { nodes?: { image?: { url?: string } | null }[] } | undefined) => (m?.nodes ?? []).map((n) => https(n?.image?.url)).filter((x): x is string => Boolean(x));

/** The quantity that can be ordered, when Shopify counts it and does not sell beyond it; null otherwise. */
export const stockOf = (v: SVariant): number | null =>
  v.inventoryItem?.tracked === true && v.inventoryPolicy === "DENY" && Number.isInteger(v.inventoryQuantity) ? Math.max(0, v.inventoryQuantity as number) : null;

/** "Black / M", from the variant's options, else its title. */
export const variantName = (v: SVariant) => text((v.selectedOptions ?? []).map((o) => o?.value).filter(Boolean).join(" / ") || v.title, 120) || "Default";

export type MenuVariant = { id: string; name: string; price: number | null; available: boolean; stock?: number; sku?: string; image_url?: string; attributes?: { name: string; value: string }[] };
export type MenuItem = {
  id: string;
  name: string;
  description?: string;
  category_ids: string[];
  price: number | null;
  image_urls: string[];
  available: boolean;
  stock?: number;
  sku?: string;
  variant_required?: true;
  variants?: MenuVariant[];
  option_groups: [];
};
export type Category = { id: string; name: string; image_url?: string };

function variantOf(v: SVariant, currency: string): MenuVariant | null {
  const id = numericId(v.id);
  if (!id) return null;
  const stock = stockOf(v);
  const sku = text(v.sku, 64);
  const image = images(v.media)[0];
  const attributes = (v.selectedOptions ?? [])
    .map((o) => ({ name: text(o?.name, 60), value: text(o?.value, 60) }))
    .filter((o) => o.name && o.value)
    .slice(0, 5);
  return {
    id,
    name: variantName(v),
    price: toMinor(v.price, currency),
    available: v.availableForSale === true && stock !== 0,
    ...(stock !== null ? { stock } : {}),
    ...(sku ? { sku } : {}),
    ...(image ? { image_url: image } : {}),
    ...(attributes.length ? { attributes } : {}),
  };
}

/** One product as a menu item, or null when it is not on offer (not active, or no id the contract takes). */
export function itemOf(p: SProduct, currency: string): MenuItem | null {
  const id = numericId(p.id);
  const name = text(p.title, 120);
  if (!id || !name || p.status !== "ACTIVE") return null;
  const description = text(p.description, 1000);
  const base = {
    id,
    name,
    ...(description ? { description } : {}),
    category_ids: (p.collections?.nodes ?? []).map((c) => numericId(c.id)).filter((x): x is string => Boolean(x)),
    image_urls: [...new Set(images(p.media))].slice(0, 5),
    option_groups: [] as [],
  };
  const variants = (p.variants?.nodes ?? []).map((v) => variantOf(v, currency)).filter((v): v is MenuVariant => Boolean(v));
  if (!variants.length) return null;
  if (p.hasOnlyDefaultVariant) {
    const [v] = variants;
    return { ...base, price: v.price, available: v.available, ...(v.stock !== undefined ? { stock: v.stock } : {}), ...(v.sku ? { sku: v.sku } : {}) };
  }
  const priced = variants.map((v) => v.price).filter((x): x is number => x !== null);
  return { ...base, price: priced.length ? Math.min(...priced) : null, available: variants.some((v) => v.available), variant_required: true, variants };
}

/** Products as the menu: items in Shopify's order (by title), and the collections they use. */
export function menuOf(products: SProduct[], currency: string): { categories: Category[]; items: MenuItem[] } {
  const items = products.map((p) => itemOf(p, currency)).filter((i): i is MenuItem => Boolean(i)).slice(0, MAX_ITEMS);
  const used = new Set(items.flatMap((i) => i.category_ids));
  const categories = new Map<string, Category>();
  for (const p of products)
    for (const c of p.collections?.nodes ?? []) {
      const id = numericId(c.id);
      const image = https(c.image?.url);
      if (id && used.has(id) && !categories.has(id)) categories.set(id, { id, name: text(c.title, 120) || "Collection", ...(image ? { image_url: image } : {}) });
    }
  return { categories: [...categories.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_CATEGORIES), items };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "sold_out" | "no_price" | "variant_required" | "insufficient_stock"; stock?: number };
export type Line = { item: string; variant?: string; name: string; options: []; quantity: number; unit_price: number; total: number; variantGid: string };

/**
 * A basket checked against the products and variants as Shopify answers them now (`nodes`, by id): each line an
 * active product, a variant of it (or its only one), on sale, in stock for the quantity asked (counted over every line
 * of that variant), with an exact price. Lines priced, or the problems per line.
 */
export function checkBasket(nodes: (SProduct | SVariant | null)[], basket: Basket, currency: string): { ok: true; lines: Line[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const products = new Map<string, SProduct>();
  const variants = new Map<string, SVariant>();
  for (const n of nodes) {
    if (!n || typeof n !== "object") continue;
    const t = (n as { __typename?: string }).__typename;
    const id = numericId(n.id);
    if (!id) continue;
    if (t === "Product") products.set(id, n as SProduct);
    if (t === "ProductVariant") variants.set(id, n as SVariant);
  }
  const problems: Problem[] = [];
  const chosen: { line: number; item: string; v: SVariant; p: SProduct; quantity: number }[] = [];
  basket.items.forEach((l, line) => {
    const no = (reason: Problem["reason"], extra: Partial<Problem> = {}) => void problems.push({ line, item: l.item, reason, ...extra });
    const p = products.get(l.item);
    if (!p || p.status !== "ACTIVE") return no("unknown_item");
    if (l.options.length) return no("unknown_option");
    let v: SVariant | undefined;
    if (l.variant) {
      v = variants.get(l.variant);
      if (!v || numericId(v.product?.id) !== l.item) return no("unknown_option");
    } else {
      if (!p.hasOnlyDefaultVariant) return no("variant_required");
      v = p.variants?.nodes?.[0];
      if (!v) return no("unknown_item");
    }
    if (v.availableForSale !== true || stockOf(v) === 0) return no("sold_out");
    if (toMinor(v.price, currency) === null) return no("no_price");
    chosen.push({ line, item: l.item, v, p, quantity: l.quantity });
  });
  // Stock over every line of one variant: two lines of 2 each need 4.
  const asked = new Map<string, number>();
  for (const c of chosen) asked.set(c.v.id, (asked.get(c.v.id) ?? 0) + c.quantity);
  for (const c of chosen) {
    const stock = stockOf(c.v);
    if (stock !== null && (asked.get(c.v.id) ?? 0) > stock) problems.push({ line: c.line, item: c.item, reason: "insufficient_stock", stock });
  }
  if (problems.length) return { ok: false, problems: problems.sort((a, b) => a.line - b.line) };
  const lines = chosen.map((c): Line => {
    const unit = toMinor(c.v.price, currency) as number;
    const title = text(c.p.title, 120);
    return {
      item: c.item,
      ...(basket.items[c.line].variant ? { variant: basket.items[c.line].variant } : {}),
      name: c.p.hasOnlyDefaultVariant ? title : text(`${title} (${variantName(c.v)})`, 200),
      options: [],
      quantity: c.quantity,
      unit_price: unit,
      total: unit * c.quantity,
      variantGid: c.v.id,
    };
  });
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}
