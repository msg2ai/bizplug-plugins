/**
 * BigCommerce's products, variants, modifiers and categories as an order/1 menu (contracts/order-1.md §5), and a basket
 * checked and priced against the products as BigCommerce has them now.
 *
 *   item          a visible physical product; its id is the product id
 *   variant       a variant with option values (size, colour...): `attributes` from its option values; a product whose
 *                 only variant is its base variant (no option values) is an item without variants
 *   price         `calculated_price` (the sale price when there is one, else the price) of the variant, in minor units
 *                 exactly (never rounded); a product with variants: its lowest
 *   available     `availability: available`, the variant not `purchasing_disabled`, and not a counted stock of 0
 *   stock         `inventory_level`, only when BigCommerce tracks inventory for the product (`product`) or its
 *                 variants (`variant`)
 *   option_groups the product's modifiers of a type with a list of values (radio buttons, rectangles, drop-down,
 *                 swatch), one value each; a value's price is its `relative` price adjuster, or a `percentage` one when
 *                 it is a whole number of minor units of an item without variants. A required modifier of any other
 *                 type (text, date, file, checkbox, product list) cannot be filled in here: the item is shown
 *                 `available: false` and quoted `no_price`. Optional ones are left out.
 *   categories    the product's categories, named from the category tree
 *
 * A product with bulk (quantity) pricing rules is shown at its price for one, and quoted `no_price`: its price at the
 * quantity asked is not worked out here. BigCommerce has no allergen fields; none are set.
 */
import { toMinor, type Basket } from "../../../kit/src/index.ts";
import type { BCategory, BModifier, BProduct, BVariant } from "./bigcommerce.ts";

export const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;
/** Modifier types whose values are a list to choose one from. */
const CHOICE = new Set(["radio_buttons", "rectangles", "dropdown", "swatch"]);

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
export const https = (v: unknown) => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

export type MenuOption = { id: string; name: string; price: number; default: boolean; modifierId: number; valueId: number };
export type MenuGroup = { id: string; name: string; min: number; max: number; options: MenuOption[] };
export type MenuVariant = { id: string; name: string; price: number | null; available: boolean; stock?: number; sku?: string; image_url?: string; attributes?: { name: string; value: string }[] };
/** An item as the menu shows it, and what an order needs of it (`sale`, never shown). */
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
  option_groups: MenuGroup[];
  sale: { productId: number; blocked: boolean; bulk: boolean };
};
export type Category = { id: string; name: string; image_url?: string };

/** The quantity that can be ordered, when BigCommerce counts it; null otherwise. */
export function stockOf(p: BProduct, v: BVariant | undefined): number | null {
  const n = p.inventory_tracking === "product" ? p.inventory_level : p.inventory_tracking === "variant" ? v?.inventory_level : null;
  return Number.isInteger(n) ? Math.max(0, n as number) : null;
}

/** The variants a customer chooses between: those with option values. None means the product is sold as itself. */
export const realVariants = (p: BProduct) => (p.variants ?? []).filter((v) => typeof v.id === "number" && (v.option_values ?? []).length > 0);
/** The variant a product without options is sold as. */
export const baseVariant = (p: BProduct) => (p.variants ?? []).find((v) => v.id === p.base_variant_id) ?? (p.variants ?? []).find((v) => !(v.option_values ?? []).length);

export const variantName = (v: BVariant) => text((v.option_values ?? []).map((o) => o?.label).filter(Boolean).join(" / "), 120) || text(v.sku, 120) || "Default";

/** A variant's price: its own calculated price, else the product's. */
const priceOf = (p: BProduct, v: BVariant | undefined, currency: string) => toMinor(v?.calculated_price ?? p.calculated_price, currency);

/** A modifier value's price in minor units, or null when it cannot be stated exactly for this item. */
function valuePrice(adj: { adjuster?: string | null; adjuster_value?: number | null } | null | undefined, base: number | null, hasVariants: boolean, currency: string): number | null {
  if (!adj || !adj.adjuster) return 0;
  if (adj.adjuster === "relative") return toMinor(adj.adjuster_value ?? 0, currency);
  if (adj.adjuster === "percentage") {
    // A percentage of each variant's own price would make one option many prices: only an item without variants.
    if (hasVariants || base === null) return null;
    const p = toMinor(adj.adjuster_value ?? 0, "EUR"); // the percentage in hundredths: 12.5 % is 1250
    if (p === null || (base * p) % 10_000 !== 0) return null;
    return (base * p) / 10_000;
  }
  return null;
}

/** The option groups of a product's modifiers, and whether one it requires cannot be chosen here. */
function groupsOf(mods: BModifier[], base: number | null, hasVariants: boolean, currency: string): { groups: MenuGroup[]; blocked: boolean } {
  const groups: MenuGroup[] = [];
  let blocked = false;
  for (const m of [...mods].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))) {
    if (typeof m.id !== "number") continue;
    if (!CHOICE.has(String(m.type))) {
      if (m.required) blocked = true;
      continue;
    }
    const options = [...(m.option_values ?? [])]
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
      .filter((x) => typeof x.id === "number" && text(x.label, 120) && x.adjusters?.purchasing_disabled?.status !== true)
      .flatMap((x): MenuOption[] => {
        const price = valuePrice(x.adjusters?.price, base, hasVariants, currency);
        // Never a rounded price: a value without an exact one is not offered.
        return price === null ? [] : [{ id: `${m.id}.${x.id}`, name: text(x.label, 120), price, default: x.is_default === true, modifierId: m.id, valueId: x.id }];
      });
    if (!options.length) {
      if (m.required) blocked = true;
      continue;
    }
    groups.push({ id: String(m.id), name: text(m.display_name, 120) || "Option", min: m.required ? 1 : 0, max: 1, options });
  }
  return { groups, blocked };
}

function variantOf(p: BProduct, v: BVariant, currency: string): MenuVariant {
  const stock = stockOf(p, v);
  const sku = text(v.sku, 64);
  const image = https(v.image_url);
  const attributes = (v.option_values ?? [])
    .map((o) => ({ name: text(o?.option_display_name, 60), value: text(o?.label, 60) }))
    .filter((o) => o.name && o.value)
    .slice(0, 5);
  return {
    id: String(v.id),
    name: variantName(v),
    price: priceOf(p, v, currency),
    available: p.availability === "available" && v.purchasing_disabled !== true && stock !== 0,
    ...(stock !== null ? { stock } : {}),
    ...(sku ? { sku } : {}),
    ...(image ? { image_url: image } : {}),
    ...(attributes.length ? { attributes } : {}),
  };
}

/** One product as a menu item, or null when it is not on offer here (hidden, digital, or no name). */
export function itemOf(p: BProduct, currency: string): MenuItem | null {
  const name = text(p.name, 120);
  if (typeof p.id !== "number" || !name || p.is_visible === false || p.type === "digital") return null;
  const description = text(p.description, 1000);
  const images = [...(p.images ?? [])].sort((a, b) => Number(b.is_thumbnail === true) - Number(a.is_thumbnail === true) || (a.sort_order ?? 0) - (b.sort_order ?? 0)).map((i) => https(i.url_standard)).filter((x): x is string => Boolean(x));
  const variants = realVariants(p);
  const base = variants.length ? undefined : baseVariant(p);
  const basePrice = variants.length ? null : priceOf(p, base, currency);
  const { groups, blocked } = groupsOf(p.modifiers ?? [], basePrice, variants.length > 0, currency);
  const common = {
    id: String(p.id),
    name,
    ...(description ? { description } : {}),
    category_ids: (p.categories ?? []).filter((c) => Number.isInteger(c)).map(String),
    image_urls: [...new Set(images)].slice(0, 5),
    option_groups: groups,
    sale: { productId: p.id, blocked, bulk: (p.bulk_pricing_rules ?? []).length > 0 },
  };
  if (!variants.length) {
    const stock = stockOf(p, base);
    const sku = text(base?.sku ?? p.sku, 64);
    return {
      ...common,
      price: basePrice,
      available: !blocked && p.availability === "available" && base?.purchasing_disabled !== true && stock !== 0,
      ...(stock !== null ? { stock } : {}),
      ...(sku ? { sku } : {}),
    };
  }
  const mapped = variants.map((v) => variantOf(p, v, currency));
  const priced = mapped.map((v) => v.price).filter((x): x is number => x !== null);
  return { ...common, price: priced.length ? Math.min(...priced) : null, available: !blocked && mapped.some((v) => v.available), variant_required: true, variants: mapped };
}

/** Products as the menu: items in the order BigCommerce answered (by name), and the categories they use. */
export function menuOf(products: BProduct[], categories: BCategory[], currency: string): { categories: Category[]; items: MenuItem[] } {
  const items = products.map((p) => itemOf(p, currency)).filter((i): i is MenuItem => Boolean(i)).slice(0, MAX_ITEMS);
  const used = new Set(items.flatMap((i) => i.category_ids));
  const named = new Map<string, Category>();
  for (const c of [...categories].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || String(a.name).localeCompare(String(b.name)))) {
    const id = String(c.category_id);
    const image = https(c.image_url);
    if (used.has(id) && c.is_visible !== false && !named.has(id)) named.set(id, { id, name: text(c.name, 120) || "Category", ...(image ? { image_url: image } : {}) });
  }
  // A category the tree did not name (hidden, or another tree's) is no category of the menu.
  for (const i of items) i.category_ids = i.category_ids.filter((id) => named.has(id));
  return { categories: [...named.values()].slice(0, MAX_CATEGORIES), items };
}

/** The menu as order/1 answers it: what an order needs stays inside. */
export function publicItem({ sale: _sale, option_groups, ...i }: MenuItem) {
  return { ...i, option_groups: option_groups.map((g) => ({ id: g.id, name: g.name, min: g.min, max: g.max, options: g.options.map((o) => ({ id: o.id, name: o.name, price: o.price, default: o.default })) })) };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "sold_out" | "options_required" | "too_many_options" | "no_price" | "variant_required" | "insufficient_stock"; stock?: number };
export type Line = {
  item: string;
  variant?: string;
  name: string;
  options: { id: string; name: string; price: number }[];
  quantity: number;
  unit_price: number;
  total: number;
  /** What the order needs (never signed or shown). */
  productId: number;
  variantId?: number;
  chosen: { modifierId: number; valueId: number }[];
};

/**
 * A basket checked against the products as BigCommerce answers them now: each line a product on offer, a variant of it
 * (or none, for a product without options), options from its modifiers, on sale, in stock for the quantity asked
 * (counted over every line of that product or variant), with an exact price. Lines priced, or the problems per line.
 */
export function checkBasket(products: BProduct[], basket: Basket, currency: string): { ok: true; lines: Line[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const problems: Problem[] = [];
  const chosen: { line: number; p: BProduct; it: MenuItem; v?: MenuVariant; vid?: number; stock: number | null; opts: MenuOption[]; quantity: number }[] = [];
  basket.items.forEach((l, line) => {
    const no = (reason: Problem["reason"]) => void problems.push({ line, item: l.item, reason });
    const p = byId.get(l.item);
    const it = p ? itemOf(p, currency) : null;
    if (!p || !it) return no("unknown_item");
    let v: MenuVariant | undefined;
    if (l.variant) {
      v = it.variants?.find((x) => x.id === l.variant);
      if (!v) return no("unknown_option");
    } else if (it.variant_required) return no("variant_required");
    const opts: MenuOption[] = [];
    for (const id of l.options) {
      const o = it.option_groups.flatMap((g) => g.options).find((x) => x.id === id);
      if (!o) return no("unknown_option");
      opts.push(o);
    }
    for (const g of it.option_groups) {
      const n = opts.filter((o) => g.options.includes(o)).length;
      if (n > g.max) return no("too_many_options");
      if (n < g.min) return no("options_required");
    }
    if (it.sale.blocked || it.sale.bulk) return no("no_price");
    const available = v ? v.available : it.available;
    if (!available) return no("sold_out");
    const price = v ? v.price : it.price;
    if (price === null) return no("no_price");
    const stock = v ? (v.stock ?? null) : (it.stock ?? null);
    chosen.push({ line, p, it, v, ...(v ? { vid: Number(v.id) } : {}), stock, opts, quantity: l.quantity });
  });
  // Stock over every line of one product or variant: two lines of 2 each need 4.
  const keyOf = (c: (typeof chosen)[number]) => (c.p.inventory_tracking === "variant" && c.vid !== undefined ? `v${c.vid}` : `p${c.p.id}`);
  const asked = new Map<string, number>();
  for (const c of chosen) asked.set(keyOf(c), (asked.get(keyOf(c)) ?? 0) + c.quantity);
  for (const c of chosen) if (c.stock !== null && (asked.get(keyOf(c)) ?? 0) > c.stock) problems.push({ line: c.line, item: String(c.p.id), reason: "insufficient_stock", stock: c.stock });
  if (problems.length) return { ok: false, problems: problems.sort((a, b) => a.line - b.line) };
  const lines: Line[] = [];
  for (const c of chosen) {
    const unit = (c.v ? (c.v.price as number) : (c.it.price as number)) + c.opts.reduce((s, o) => s + o.price, 0);
    // A negative price is not something BigCommerce sells at.
    if (unit < 0) return { ok: false, problems: [{ line: c.line, item: String(c.p.id), reason: "no_price" }] };
    lines.push({
      item: String(c.p.id),
      ...(c.v ? { variant: c.v.id } : {}),
      name: c.v ? text(`${c.it.name} (${c.v.name})`, 200) : c.it.name,
      options: c.opts.map((o) => ({ id: o.id, name: o.name, price: o.price })),
      quantity: c.quantity,
      unit_price: unit,
      total: unit * c.quantity,
      productId: c.p.id,
      ...(c.vid !== undefined ? { variantId: c.vid } : {}),
      chosen: c.opts.map((o) => ({ modifierId: o.modifierId, valueId: o.valueId })),
    });
  }
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}
