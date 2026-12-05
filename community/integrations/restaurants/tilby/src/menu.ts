/**
 * Tilby's items, categories and departments as an order/1 menu (contracts/order-1.md §5), and a basket priced from it.
 *
 * Prices: an item has ten price lists (`price1` ... `price10`, decimal euros, VAT included as Italian prices are); the
 * connection names the one online orders use (default 1). Each price list has its own department (`department_id` for
 * list 1, `department<N>_id` for the others), and a department carries the VAT rate (`vat.value`) a sale item needs.
 * Options: an item's `variations` (and its category's) are choices of one value each, a value adding
 * `price_difference` as an amount or, with `price_difference_type: "perc"`, as a percentage of the item's price.
 * Nothing is ever rounded. An item whose price is not a whole number of cents has no price (`price: null`, which
 * order/1 allows) and is not quoted. An option whose price is not a whole number of cents is left out of the menu
 * (order/1 requires an exact integer for an option), so a basket naming it is refused as `unknown_option`; when that
 * leaves a required choice with nothing to choose, the item is shown `available: false` and quoted as `no_price`.
 */
import { toMinor, type Basket } from "../../../kit/src/index.ts";
import type { TilbyCategory, TilbyDepartment, TilbyItem, TilbyVariation } from "./tilby.ts";

export type MenuOption = { id: string; name: string; price: number; default: boolean; variationId: number; valueId: number };
export type MenuGroup = { id: string; name: string; min: number; max: number; options: MenuOption[] };
/** An item as the menu shows it, and what a sale needs of it (`sale`, never shown). */
export type MenuItem = {
  id: string;
  name: string;
  description?: string;
  category_ids: string[];
  price: number | null;
  tax_rate?: number;
  image_urls: string[];
  allergens?: string[];
  available: boolean;
  /** A required choice whose every value had no exact price: shown `available: false`, quoted `no_price` (never shown). */
  unpriced?: true;
  option_groups: MenuGroup[];
  sale: { itemId: number; sku?: string; categoryId?: number; categoryName?: string; department: TilbyDepartment | null; vatPerc: number | null };
};
export type Menu = { currency: string; categories: { id: string; name: string; image_url?: string }[]; items: MenuItem[] };

const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;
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
const live = <T extends { deleted_at?: string | null }>(x: T | null | undefined): x is T => Boolean(x) && !x!.deleted_at;
const byIndex = <T extends { index?: number | null; name?: string }>(a: T, b: T) => (a.index ?? 1e9) - (b.index ?? 1e9) || String(a.name ?? "").localeCompare(String(b.name ?? ""));

/** The department of an item's price list: `department_id` for list 1, `department<N>_id` for the others, else list 1's. */
export function departmentOf(item: TilbyItem, priceList: number): number | null {
  const own = priceList === 1 ? item.department_id : item[`department${priceList}_id`];
  return typeof own === "number" ? own : typeof item.department_id === "number" ? item.department_id : null;
}

/** An option's price in minor units, from the item's base price when it is a percentage; null when not exact. */
function optionPrice(diff: unknown, type: unknown, base: number | null, currency: string): number | null {
  if (diff === null || diff === undefined) return 0;
  if (type === "perc") {
    if (base === null) return null;
    // The percentage in hundredths (10.5 % is 1050), then the amount only if it is a whole number of minor units.
    const p = toMinor(diff, "EUR");
    if (p === null || (base * p) % 10_000 !== 0) return null;
    return (base * p) / 10_000;
  }
  return toMinor(diff, currency);
}

/** The option groups of an item, without the values that have no exact price; `unpriced` when a required group lost every value. */
function groupsOf(variations: TilbyVariation[], base: number | null, currency: string): { groups: MenuGroup[]; unpriced: boolean } {
  const seen = new Set<number>();
  const out: MenuGroup[] = [];
  let unpriced = false;
  for (const v of [...variations].filter(live).sort(byIndex)) {
    if (typeof v.id !== "number" || seen.has(v.id)) continue;
    seen.add(v.id);
    const values = (v.variation_values ?? [])
      .filter(live)
      .sort((a, b) => (a.index ?? 1e9) - (b.index ?? 1e9))
      .filter((x) => typeof x.id === "number" && text(x.value, 120));
    const options = values.flatMap((x): MenuOption[] => {
      const price = optionPrice(x.price_difference, x.price_difference_type, base, currency);
      // Never a rounded price: a value without an exact one is not offered.
      return price === null ? [] : [{ id: `${v.id}.${x.id}`, name: text(x.value, 120), price, default: x.default_value === true, variationId: v.id!, valueId: x.id! }];
    });
    if (!options.length) {
      // A required choice with nothing that can be priced: the item cannot be ordered.
      if (v.required && values.length) unpriced = true;
      continue;
    }
    // A Tilby variation takes one value (a sale item's variations name one variation_value_id each).
    out.push({ id: String(v.id), name: text(v.name, 120) || "Option", min: v.required ? 1 : 0, max: 1, options });
  }
  return { groups: out, unpriced };
}

export function mapMenu(items: TilbyItem[], categories: TilbyCategory[], departments: TilbyDepartment[], priceList: number, currency: string): Menu {
  const cats = new Map(categories.filter(live).map((c) => [c.id, c]));
  const shown = (id: number | null | undefined) => (typeof id === "number" ? cats.get(id) : undefined);
  const depts = new Map(departments.map((d) => [d.id, d]));
  const mapped = items
    // On sale, not deleted, and not in a category Tilby hides from order screens (`display: false`).
    .filter((i) => live(i) && i.on_sale !== false && typeof i.id === "number" && text(i.name, 120) && shown(i.category_id)?.display !== false)
    .map((i): MenuItem & { order: [number, number] } => {
      const cat = shown(i.category_id);
      const price = i.request_weighing ? null : toMinor(i[`price${priceList}`], currency);
      const dept = depts.get(departmentOf(i, priceList) ?? -1) ?? null;
      const vat = typeof dept?.vat?.value === "number" ? dept.vat.value : typeof i.vat_perc === "number" ? i.vat_perc : null;
      const images = [...(i.images ?? []).filter(live).map((x) => https(x.image_url)), https(i.thumbnail)].filter((x): x is string => Boolean(x));
      const allergens = (i.allergens ?? []).map((a) => text(a?.name, 60)).filter(Boolean).slice(0, 20);
      const description = text(i.description, 1000);
      const { groups, unpriced } = groupsOf([...(cat?.variations ?? []), ...(i.variations ?? [])], price, currency);
      return {
        id: String(i.id),
        name: text(i.name, 120),
        ...(description ? { description } : {}),
        category_ids: cat ? [String(cat.id)] : [],
        price,
        ...(vat !== null ? { tax_rate: vat } : {}),
        image_urls: [...new Set(images)].slice(0, 5),
        ...(allergens.length ? { allergens } : {}),
        available: !unpriced,
        ...(unpriced ? { unpriced: true as const } : {}),
        option_groups: groups,
        sale: { itemId: i.id, ...(i.sku ? { sku: i.sku } : {}), ...(cat ? { categoryId: cat.id, categoryName: text(cat.name, 120) } : {}), department: dept, vatPerc: vat },
        order: [cat?.index ?? 1e9, i.index ?? 1e9],
      };
    })
    .sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.name.localeCompare(b.name))
    .slice(0, MAX_ITEMS)
    .map(({ order: _order, ...item }) => item);
  const used = new Set(mapped.flatMap((i) => i.category_ids));
  const categoryList = [...cats.values()]
    .filter((c) => used.has(String(c.id)))
    .sort(byIndex)
    .slice(0, MAX_CATEGORIES)
    .map((c) => ({ id: String(c.id), name: text(c.name, 120) || "Menu", ...(https(c.image_url) ? { image_url: https(c.image_url)! } : {}) }));
  return { currency, categories: categoryList, items: mapped };
}

/** The menu as order/1 answers it: what a sale needs stays inside. */
export function publicMenu(menu: Menu) {
  return {
    currency: menu.currency,
    minor_unit: true,
    prices_include_tax: true,
    categories: menu.categories,
    items: menu.items.map(({ sale: _sale, unpriced: _unpriced, option_groups, ...i }) => ({ ...i, option_groups: option_groups.map((g) => ({ id: g.id, name: g.name, min: g.min, max: g.max, options: g.options.map((o) => ({ id: o.id, name: o.name, price: o.price, default: o.default })) })) })),
  };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "sold_out" | "options_required" | "too_many_options" | "no_price" };
export type PricedLine = {
  item: string;
  name: string;
  options: { id: string; name: string; price: number }[];
  quantity: number;
  unit_price: number;
  total: number;
  tax_rate?: number;
  /** What the sale needs (never signed or shown). */
  menuItem: MenuItem;
  chosen: MenuOption[];
};

/** A basket priced line by line from the menu, or the problems that stop it. Variants: Tilby items have none here. */
export function priceBasket(menu: Menu, basket: Basket): { ok: true; lines: PricedLine[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const problems: Problem[] = [];
  const lines: PricedLine[] = [];
  basket.items.forEach((l, line) => {
    const it = menu.items.find((i) => i.id === l.item);
    const no = (reason: Problem["reason"]) => problems.push({ line, item: l.item, reason });
    if (!it) return no("unknown_item");
    if (it.unpriced) return no("no_price");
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
    // A sale item needs a department and a VAT rate: without them the item cannot reach the till.
    if (it.price === null || !it.sale.department || it.sale.vatPerc === null) return no("no_price");
    const unit = it.price + chosen.reduce((s, o) => s + o.price, 0);
    if (unit < 0) return no("no_price");
    lines.push({ item: it.id, name: it.name, options: chosen.map((o) => ({ id: o.id, name: o.name, price: o.price })), quantity: l.quantity, unit_price: unit, total: unit * l.quantity, ...(it.tax_rate !== undefined ? { tax_rate: it.tax_rate } : {}), menuItem: it, chosen });
  });
  if (problems.length) return { ok: false, problems };
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}

/**
 * The VAT already in the prices, per rate, for the offer's information: `total × rate / (100 + rate)`, rounded half
 * up to a minor unit (the total itself is exact and is what is paid).
 */
export function includedTaxes(lines: PricedLine[]): { label: string; rate: number; amount: number; included: true }[] {
  const byRate = new Map<number, number>();
  for (const l of lines) if (l.tax_rate !== undefined) byRate.set(l.tax_rate, (byRate.get(l.tax_rate) ?? 0) + l.total);
  return [...byRate].sort((a, b) => a[0] - b[0]).map(([rate, total]) => ({ label: `IVA ${rate}%`, rate, amount: Math.round((total * rate) / (100 + rate)), included: true as const }));
}
