/**
 * Foodics products, categories and modifiers as an order/1 menu (contracts/order-1.md §5), for one branch, and a
 * basket priced from it.
 *
 *   item       a product that is active, ready (`is_ready`), not deleted, and not inactive in the branch
 *              (`branches[].pivot.is_active`); its id is Foodics' product id
 *   price      the branch's own price (`branches[].pivot.price`) when it has one, else `price`; in minor units exactly,
 *              never rounded. Open price (`pricing_method: 2`) and sold by weight (`selling_method: 2`): no price
 *   available  not out of stock in the branch (`branches[].pivot.is_in_stock: false`)
 *   options    each modifier attached to the product is an option group (`pivot.minimum_options`,
 *              `pivot.maximum_options`), its options the modifier's active options in stock in the branch, without the
 *              product's `excluded_options_ids`, `default` from `default_options_ids`
 *
 * Left out, because Foodics cannot say them exactly here: a modifier with free options (`free_options` > 0: which
 * options are free is not documented), so its product is shown but not quoted; allergens (not part of a product);
 * a tax rate per item (a product carries a tax group; the quote shows the rates Foodics applies). Non-revenue
 * products (`is_non_revenue`) and combos are not offered.
 */
import { toMinor, type Basket } from "../../../kit/src/index.ts";
import type { FBranch, FModifier, FOption, FProduct } from "./foodics.ts";

export const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;

export type MenuOption = { id: string; name: string; price: number; default: boolean };
export type MenuGroup = { id: string; name: string; min: number; max: number; options: MenuOption[] };
export type MenuItem = {
  id: string;
  name: string;
  description?: string;
  category_ids: string[];
  price: number | null;
  image_urls: string[];
  available: boolean;
  option_groups: MenuGroup[];
  /** Shown, never quoted: a required choice with nothing to choose, or a modifier with free options (never shown). */
  unpriced?: true;
  sku?: string;
};
export type Menu = { currency: string; taxIncluded: boolean; categories: { id: string; name: string; image_url?: string }[]; items: MenuItem[]; truncated: boolean };

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").replace(/ ([,.;:!?])/g, "$1").trim().slice(0, max) : "");
const https = (v: unknown) => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};
const ID = /^[A-Za-z0-9._:-]{1,64}$/;
const live = <T extends { deleted_at?: string | null }>(x: T | null | undefined): x is T => Boolean(x) && !x!.deleted_at;
const inBranch = (rows: FBranch[] | undefined, branchId: string) => (rows ?? []).find((b) => b?.id === branchId)?.pivot;

/** An option's price in the branch, in minor units; null when it is not an exact amount. */
function optionOf(o: FOption, branchId: string, currency: string, defaults: Set<string>): MenuOption | null {
  const pivot = inBranch(o.branches, branchId);
  if (!live(o) || !ID.test(String(o.id)) || o.is_active === false || o.is_in_stock === false || pivot?.is_active === false || pivot?.is_in_stock === false) return null;
  const name = text(o.name, 120);
  const raw = typeof pivot?.price === "number" ? pivot.price : o.price;
  const price = toMinor(raw ?? 0, currency);
  if (!name || price === null) return null;
  return { id: o.id, name, price, default: defaults.has(o.id) };
}

function groupsOf(mods: FModifier[], branchId: string, currency: string): { groups: MenuGroup[]; unpriced: boolean } {
  let unpriced = false;
  const groups: MenuGroup[] = [];
  const sorted = [...mods].filter((m) => live(m) && m.is_ready !== false && ID.test(String(m.id))).sort((a, b) => (a.pivot?.index ?? 1e9) - (b.pivot?.index ?? 1e9));
  for (const m of sorted) {
    const p = m.pivot ?? {};
    const min = Number.isInteger(p.minimum_options) ? Math.max(0, p.minimum_options as number) : 0;
    const excluded = new Set(p.excluded_options_ids ?? []);
    const defaults = new Set(p.default_options_ids ?? []);
    const options = (m.options ?? [])
      .filter((o) => !excluded.has(o.id))
      .sort((a, b) => (a.index ?? 1e9) - (b.index ?? 1e9))
      .map((o) => optionOf(o, branchId, currency, defaults))
      .filter((o): o is MenuOption => Boolean(o))
      .slice(0, 50);
    // Which options a free allowance covers is not documented: never a price that might be wrong.
    if ((p.free_options ?? 0) > 0) unpriced = true;
    // A basket names an option once (quantity 1 for each unit of the line), so a group takes at most as many as it lists.
    const max = Math.min(Number.isInteger(p.maximum_options) && (p.maximum_options as number) > 0 ? (p.maximum_options as number) : options.length, options.length);
    if (min > options.length) {
      unpriced = true;
      continue;
    }
    if (!options.length) continue;
    groups.push({ id: m.id, name: text(m.name, 120) || "Options", min, max: Math.max(max, min), options });
  }
  return { groups, unpriced };
}

/** One product as a menu item for this branch, or null when it is not on offer there. */
export function itemOf(p: FProduct, branchId: string, currency: string): MenuItem | null {
  const name = text(p.name, 120);
  const pivot = inBranch(p.branches, branchId);
  if (!live(p) || !ID.test(String(p.id)) || !name || p.is_active === false || p.is_ready === false || p.is_non_revenue === true || pivot?.is_active === false) return null;
  const raw = typeof pivot?.price === "number" ? pivot.price : p.price;
  const price = p.pricing_method === 2 || p.selling_method === 2 || raw === null || raw === undefined ? null : toMinor(raw, currency);
  const { groups, unpriced } = groupsOf(p.modifiers ?? [], branchId, currency);
  const description = text(p.description, 1000);
  const image = https(p.image);
  const category = live(p.category) && ID.test(String(p.category.id)) ? p.category.id : null;
  const sku = text(p.sku, 64);
  return {
    id: p.id,
    name,
    ...(description ? { description } : {}),
    category_ids: category ? [category] : [],
    price,
    image_urls: image ? [image] : [],
    available: pivot?.is_in_stock !== false && !unpriced,
    option_groups: groups,
    ...(unpriced ? { unpriced: true as const } : {}),
    ...(sku ? { sku } : {}),
  };
}

export function mapMenu(products: FProduct[], branchId: string, currency: string, taxIncluded: boolean, more: boolean): Menu {
  const items = products.map((p) => itemOf(p, branchId, currency)).filter((i): i is MenuItem => Boolean(i));
  const used = new Set(items.flatMap((i) => i.category_ids));
  const categories = new Map<string, { id: string; name: string; image_url?: string }>();
  for (const p of products) {
    const c = p.category;
    if (!c || !used.has(c.id) || categories.has(c.id)) continue;
    const image = https(c.image);
    categories.set(c.id, { id: c.id, name: text(c.name, 120) || "Menu", ...(image ? { image_url: image } : {}) });
  }
  const sortedCats = [...categories.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_CATEGORIES);
  const order = new Map(sortedCats.map((c, i) => [c.id, i]));
  const sorted = items.sort((a, b) => (order.get(a.category_ids[0]) ?? 1e9) - (order.get(b.category_ids[0]) ?? 1e9) || a.name.localeCompare(b.name));
  return { currency, taxIncluded, categories: sortedCats, items: sorted.slice(0, MAX_ITEMS), truncated: more || sorted.length > MAX_ITEMS };
}

/** The menu as order/1 answers it, narrowed by a search when asked (BizPlug may also filter itself). */
export function publicMenu(menu: Menu, search: { q?: string; category?: string } = {}) {
  const words = (search.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const items = menu.items.filter((i) => (!search.category || i.category_ids.includes(search.category)) && words.every((w) => `${i.name} ${i.description ?? ""}`.toLowerCase().includes(w)));
  return {
    currency: menu.currency,
    minor_unit: true,
    prices_include_tax: menu.taxIncluded,
    categories: menu.categories,
    items: items.map(({ unpriced: _u, ...i }) => i),
    ...(menu.truncated ? { truncated: true } : {}),
  };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "sold_out" | "options_required" | "too_many_options" | "no_price" };
export type PricedLine = { item: string; name: string; options: { id: string; name: string; price: number }[]; quantity: number; unit_price: number; total: number; basePrice: number };

/** A basket priced line by line from the menu, or the problems that stop it. Foodics products have no variants here. */
export function priceBasket(menu: Menu, basket: Basket): { ok: true; lines: PricedLine[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const problems: Problem[] = [];
  const lines: PricedLine[] = [];
  basket.items.forEach((l, line) => {
    const it = menu.items.find((i) => i.id === l.item);
    const no = (reason: Problem["reason"]) => void problems.push({ line, item: l.item, reason });
    if (!it) return no("unknown_item");
    if (it.unpriced || it.price === null) return no("no_price");
    if (!it.available) return no("sold_out");
    if (l.variant) return no("unknown_option");
    const chosen: MenuOption[] = [];
    for (const id of l.options) {
      const o = it.option_groups.flatMap((g) => g.options).find((x) => x.id === id);
      if (!o) return no("unknown_option");
      chosen.push(o);
    }
    for (const g of it.option_groups) {
      const n = chosen.filter((o) => g.options.includes(o)).length;
      if (n > g.max) return no("too_many_options");
      if (n < g.min) return no("options_required");
    }
    const unit = it.price + chosen.reduce((s, o) => s + o.price, 0);
    if (unit < 0) return no("no_price");
    lines.push({ item: it.id, name: it.name, options: chosen.map((o) => ({ id: o.id, name: o.name, price: o.price })), quantity: l.quantity, unit_price: unit, total: unit * l.quantity, basePrice: it.price });
  });
  if (problems.length) return { ok: false, problems };
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}
