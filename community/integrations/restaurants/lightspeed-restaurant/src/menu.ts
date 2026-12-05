/**
 * A K-Series menu (GET /o/op/2/menu/load/{menuId}) as an order/1 menu, and a basket priced from it.
 *
 *   categories      the menu's top-level groups (screens); an item in a sub-screen belongs to its screen
 *   items           `menuItem` entries with a SKU (an order names items by SKU), not `asSubItem` (a sub-item is not
 *                   sold alone); one item per SKU, in every screen it shows on
 *   price           `productPrice` (decimal, major unit) in minor units exactly, or null: never rounded
 *   tax             `taxIncludedInPrice` per item; `defaultTaxPercentage` as the item's tax_rate
 *   option groups   `menuModifierGroups` (product modifiers, ordered as sub-items by their SKU, each adding its own
 *                   `productPrice`), and `productionInstructionList` (cooking and the like, free, ordered as
 *                   `modifiers` by `ikentooModifierId`)
 *   photos, text    `itemRichData`: https image links only, the first `texts[].description`, `allergenCodes` as given
 *   left out        combos (`menuDeal`), and anything without a SKU or price that cannot be ordered exactly
 */
import { MENU_ID, plain, toMinor, type Basket } from "../../../kit/src/index.ts";

export type Option = { id: string; name: string; price: number; default: boolean; order: { sku: string } | { modifierId: string } };
export type Group = { id: string; name: string; min: number; max: number; options: Option[] };
export type Item = {
  id: string;
  name: string;
  description?: string;
  category_ids: string[];
  price: number | null;
  tax_rate?: number;
  image_urls: string[];
  allergens?: string[];
  available: boolean;
  stock?: number;
  option_groups: Group[];
  /** Tax is in the price (EU menus); false: added at the till (never shown). */
  taxIncluded: boolean;
  /** A required choice that lost every option for want of an exact price (never shown). */
  unpriced?: true;
};
export type Menu = { currency: string; categories: { id: string; name: string }[]; items: Item[] };

const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;
const record = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === "object" && !Array.isArray(v); // eslint-disable-line @typescript-eslint/no-explicit-any
const https = (v: unknown) => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};
const sku = (v: unknown) => (typeof v === "string" && v.length <= 25 && MENU_ID.test(v) ? v : null);

/** The option groups of an item: product modifier groups, then production instructions. */
function groupsOf(e: Record<string, any>, currency: string): { groups: Group[]; unpriced: boolean } { // eslint-disable-line @typescript-eslint/no-explicit-any
  const groups: Group[] = [];
  let unpriced = false;
  (Array.isArray(e.menuModifierGroups) ? e.menuModifierGroups : []).filter(record).forEach((g: Record<string, any>, i: number) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const all = (Array.isArray(g.productModifiers) ? g.productModifiers : []).filter((m: unknown) => record(m) && sku(m.sku));
    const options: Option[] = all.flatMap((m: Record<string, unknown>) => {
      const price = toMinor(m.productPrice ?? 0, currency);
      const name = plain(m.productName, 120);
      return price === null || !name ? [] : [{ id: `p${i}.${m.sku}`, name, price, default: false, order: { sku: m.sku as string } }];
    });
    const min = Number.isInteger(g.minimumSelection) && g.minimumSelection > 0 ? g.minimumSelection : g.mustSelectAnItem === true ? 1 : 0;
    if (!options.length) {
      if (min > 0 && all.length) unpriced = true;
      return;
    }
    const most = g.multiSelectionPermitted === true ? options.length : 1;
    const max = Number.isInteger(g.maximumSelection) && g.maximumSelection > 0 ? Math.min(g.maximumSelection, options.length) : most;
    if (min > max) unpriced = true;
    groups.push({ id: `p${i}`, name: plain(g.description, 120) || "Options", min: Math.min(min, max), max, options });
  });
  for (const g of (Array.isArray(e.productionInstructionList) ? e.productionInstructionList : []).filter(record)) {
    const options: Option[] = (Array.isArray(g.productionInstructionList) ? g.productionInstructionList : [])
      .filter((x: unknown) => record(x) && Number.isSafeInteger(x.ikentooModifierId) && plain(x.instruction, 120))
      .map((x: Record<string, unknown>) => ({ id: `i.${x.ikentooModifierId}`, name: plain(x.instruction, 120), price: 0, default: false, order: { modifierId: String(x.ikentooModifierId) } }));
    if (!options.length || !Number.isSafeInteger(g.productionIntructionGroupId)) continue;
    groups.push({ id: `i${g.productionIntructionGroupId}`, name: plain(g.productionInstructionGroupName, 120) || "Instructions", min: 0, max: g.multiSelectionPermitted === true ? options.length : 1, options });
  }
  return { groups, unpriced };
}

/** The menu as order/1 shows it, with what is left at `restricted` (a sales restriction's count left, by SKU). */
export function mapMenu(raw: Record<string, unknown>, currency: string, restricted: Map<string, number>): Menu {
  const categories: { id: string; name: string }[] = [];
  const items = new Map<string, Item>();
  const visit = (entries: unknown, category: string) => {
    for (const e of (Array.isArray(entries) ? entries : []).filter(record)) {
      if (e["@type"] === "group") visit(e.menuEntry, category);
      if (e["@type"] !== "menuItem" || e.asSubItem === true) continue;
      const id = sku(e.sku);
      const name = plain(e.productName, 120);
      if (!id || !name) continue;
      const seen = items.get(id);
      if (seen) {
        if (!seen.category_ids.includes(category)) seen.category_ids.push(category);
        continue;
      }
      const rich = record(e.itemRichData) ? e.itemRichData : {};
      const texts = (Array.isArray(rich.texts) ? rich.texts : []).filter(record);
      const description = plain(texts.find((t: Record<string, unknown>) => plain(t.description, 1000))?.description, 1000);
      const images = [rich.rawImageUrl, rich.squareImageUrl, rich.previewImageUrl].map(https).filter((u): u is string => u !== null);
      const allergens = (Array.isArray(rich.allergenCodes) ? rich.allergenCodes : []).map((a: unknown) => plain(a, 60)).filter(Boolean).slice(0, 20);
      const { groups, unpriced } = groupsOf(e, currency);
      const left = restricted.get(id);
      items.set(id, {
        id,
        name,
        ...(description ? { description } : {}),
        category_ids: [category],
        price: toMinor(e.productPrice, currency),
        ...(Number.isFinite(e.defaultTaxPercentage) ? { tax_rate: e.defaultTaxPercentage } : {}),
        image_urls: [...new Set(images)].slice(0, 5),
        ...(allergens.length ? { allergens } : {}),
        available: !unpriced && left !== 0,
        ...(left !== undefined ? { stock: left } : {}),
        option_groups: groups,
        taxIncluded: e.taxIncludedInPrice === true,
        ...(unpriced ? { unpriced: true as const } : {}),
      });
    }
  };
  for (const g of (raw.menuEntryGroups as unknown[]).filter(record)) {
    const id = typeof g.id === "string" && MENU_ID.test(g.id) ? g.id : null;
    if (!id || categories.length >= MAX_CATEGORIES) continue;
    visit(g.menuEntry, id);
    if (!categories.some((c) => c.id === id) && [...items.values()].some((i) => i.category_ids.includes(id))) categories.push({ id, name: plain(g.name, 120) || "Menu" });
  }
  return { currency, categories, items: [...items.values()].slice(0, MAX_ITEMS) };
}

/** What order/1 shows of the menu: what an order needs of an option stays inside. */
export function publicMenu(menu: Menu) {
  return {
    currency: menu.currency,
    minor_unit: true,
    prices_include_tax: menu.items.every((i) => i.taxIncluded),
    categories: menu.categories,
    items: menu.items.map(({ taxIncluded: _t, unpriced: _u, option_groups, ...i }) => ({ ...i, option_groups: option_groups.map((g) => ({ id: g.id, name: g.name, min: g.min, max: g.max, options: g.options.map(({ order: _o, ...o }) => o) })) })),
  };
}

export type Problem = { line: number; item: string; reason: string; stock?: number };
export type Line = { item: string; name: string; options: { id: string; name: string; price: number }[]; quantity: number; unit_price: number; total: number; tax_rate?: number; chosen: Option[]; taxIncluded: boolean };

/** A basket priced line by line from the menu, or the problems that stop it. K-Series menu items have no variants. */
export function priceBasket(menu: Menu, basket: Basket): { lines: Line[]; subtotal: number } | { problems: Problem[] } {
  const problems: Problem[] = [];
  const lines: Line[] = [];
  const asked = new Map<string, number>();
  basket.items.forEach((l, line) => {
    const no = (reason: string) => void problems.push({ line, item: l.item, reason });
    const it = menu.items.find((i) => i.id === l.item);
    if (!it) return no("unknown_item");
    if (it.unpriced) return no("no_price");
    if (!it.available) return no("sold_out");
    if (l.variant) return no("unknown_option");
    const all = it.option_groups.flatMap((g) => g.options);
    const chosen: Option[] = [];
    for (const id of l.options) {
      const o = all.find((x) => x.id === id);
      if (!o) return no("unknown_option");
      chosen.push(o);
    }
    for (const g of it.option_groups) {
      const n = chosen.filter((o) => g.options.includes(o)).length;
      if (n > g.max) return no("too_many_options");
      if (n < g.min) return no("options_required");
    }
    if (it.price === null) return no("no_price");
    const unit = it.price + chosen.reduce((s, o) => s + o.price, 0);
    if (unit < 0) return no("no_price");
    asked.set(it.id, (asked.get(it.id) ?? 0) + l.quantity);
    lines.push({ item: it.id, name: it.name, options: chosen.map((o) => ({ id: o.id, name: o.name, price: o.price })), quantity: l.quantity, unit_price: unit, total: unit * l.quantity, ...(it.tax_rate !== undefined ? { tax_rate: it.tax_rate } : {}), chosen, taxIncluded: it.taxIncluded });
  });
  basket.items.forEach((l, line) => {
    const it = menu.items.find((i) => i.id === l.item);
    if (it?.stock !== undefined && (asked.get(it.id) ?? 0) > it.stock && !problems.some((p) => p.line === line)) problems.push({ line, item: l.item, reason: "insufficient_stock", stock: it.stock });
  });
  if (problems.length) return { problems: problems.sort((a, b) => a.line - b.line) };
  return { lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}
