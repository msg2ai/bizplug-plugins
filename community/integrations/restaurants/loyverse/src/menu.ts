/**
 * Loyverse's items, categories, modifiers and taxes as an order/1 menu (contracts/order-1.md §5) for one store, and a
 * basket priced from it.
 *
 * Prices: a variant's price in the connection's store is its `stores[]` entry for that store (`pricing_type`,
 * `price`, `available_for_sale`), else its `default_pricing_type` and `default_price` (Variant: "the price of the
 * variant in each store is equal to this value by default unless different value is specified in the stores array").
 * `VARIABLE` pricing (the price is typed at the till) and `sold_by_weight` give no price. A price is taken only when it
 * is a whole number of minor units: nothing is ever rounded.
 *
 * Taxes: an item's `tax_ids` that apply in the store. An `INCLUDED` tax is already in the price (PostLineItem.price
 * "includes taxes which type is INCLUDED"). An `ADDED` tax is added on top, and how Loyverse rounds it is not
 * documented: an item with an ADDED tax is shown with `price: null` and never quoted (README: Limits).
 *
 * Options: the item's `modifiers_ids` available in the store; each modifier is an optional group whose options add
 * their `price`. Loyverse's API says nothing of a required or a single choice, so a group is `min: 0`, `max` all its
 * options. Variants: an item with option names (`option1_name`...) is sold as one of its variants; an item with one
 * variant and no option names is one menu item, priced by that variant.
 */
import { MENU_ID, plain, toMinor, type Basket } from "../../../kit/src/index.ts";
import type { Category, Item, Modifier, Tax, Variant } from "./system.ts";

const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;

export type MenuOption = { id: string; name: string; price: number; default: boolean };
export type MenuGroup = { id: string; name: string; min: number; max: number; options: MenuOption[] };
export type MenuVariant = { id: string; name: string; price: number | null; available: boolean; sku?: string; attributes?: { name: string; value: string }[] };
/** An item as the menu shows it, and what a receipt needs of it (`sale`, never shown). */
export type MenuItem = {
  id: string;
  name: string;
  description?: string;
  category_ids: string[];
  price: number | null;
  tax_rate?: number;
  image_urls: string[];
  available: boolean;
  sku?: string;
  variant_required?: true;
  variants?: MenuVariant[];
  option_groups: MenuGroup[];
  sale: {
    /** The variant a line without one is sold as (an item with a single variant). */
    variantId?: string;
    /** The INCLUDED taxes that apply in the store: sent with each receipt line. */
    taxIds: string[];
    /** One INCLUDED tax, for the offer's informational tax line. */
    tax?: { id: string; name: string; rate: number };
  };
};
export type Menu = { currency: string; categories: { id: string; name: string }[]; items: MenuItem[]; truncated: boolean };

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
/** True when a record that lists its stores (`stores: [ids]`) is available in this store. No list: every store. */
const inStore = (stores: unknown, storeId: string) => !Array.isArray(stores) || stores.includes(storeId);

/** A variant in the store: its exact price (null when it has none) and whether it is on sale there. */
export function variantInStore(v: Variant, storeId: string, currency: string): { price: number | null; available: boolean } {
  const own = (v.stores ?? []).find((s) => s && s.store_id === storeId);
  const type = own?.pricing_type ?? v.default_pricing_type ?? "VARIABLE";
  const amount = own && own.price !== undefined && own.price !== null ? own.price : v.default_price;
  const price = type === "FIXED" ? toMinor(amount, currency) : null;
  return { price: price !== null && price >= 0 ? price : null, available: own?.available_for_sale !== false };
}

export function mapMenu(input: { items: Item[]; categories: Category[]; modifiers: Modifier[]; taxes: Tax[] }, storeId: string, currency: string): Menu {
  const cats = new Map(input.categories.filter(live).map((c) => [c.id, c]));
  const mods = new Map(input.modifiers.filter((m) => live(m) && inStore(m.stores, storeId)).map((m) => [m.id, m]));
  const taxes = new Map(input.taxes.filter((t) => live(t) && inStore(t.stores, storeId)).map((t) => [t.id, t]));
  const mapped: MenuItem[] = [];
  for (const i of input.items) {
    const name = plain(i.item_name, 120);
    if (!live(i) || !MENU_ID.test(i.id) || !name) continue;
    const variants = (i.variants ?? []).filter((v) => live(v) && typeof v.variant_id === "string" && MENU_ID.test(v.variant_id));
    if (!variants.length) continue;
    const itemTaxes = (i.tax_ids ?? []).map((id) => taxes.get(id)).filter((t): t is Tax => Boolean(t));
    // A tax added on top of the price, rounded in a way Loyverse does not document: shown, never quoted.
    const added = itemTaxes.some((t) => t.type !== "INCLUDED");
    const included = itemTaxes.filter((t) => t.type === "INCLUDED" && typeof t.rate === "number");
    const tax = included.length === 1 ? { id: included[0].id, name: plain(included[0].name, 60) || "Tax", rate: included[0].rate as number } : undefined;
    const priced = (p: number | null) => (added || i.sold_by_weight ? null : p);
    const groups: MenuGroup[] = (i.modifiers_ids ?? [])
      .map((id) => mods.get(id))
      .filter((m): m is Modifier => Boolean(m) && MENU_ID.test(m!.id))
      .sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9))
      .flatMap((m) => {
        const options = (m.modifier_options ?? [])
          .filter((o) => live(o) && typeof o.id === "string" && MENU_ID.test(o.id) && plain(o.name, 120))
          .sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9))
          // Never a rounded price: an option without an exact one is not offered.
          .flatMap((o) => {
            const price = toMinor(o.price ?? 0, currency);
            return price === null ? [] : [{ id: o.id, name: plain(o.name, 120), price, default: false }];
          });
        return options.length ? [{ id: m.id, name: plain(m.name, 120) || "Options", min: 0, max: options.length, options }] : [];
      });
    const description = plain(i.description, 1000).replace(/ ([,.;:!?])/g, "$1");
    const image = https(i.image_url);
    const category = typeof i.category_id === "string" && cats.has(i.category_id) && MENU_ID.test(i.category_id) ? [i.category_id] : [];
    const base = { id: i.id, name, ...(description ? { description } : {}), category_ids: category, ...(tax ? { tax_rate: tax.rate } : {}), image_urls: image ? [image] : [], option_groups: groups };
    const sale = { taxIds: included.map((t) => t.id), ...(tax ? { tax } : {}) };
    const optionNames = [i.option1_name, i.option2_name, i.option3_name].map((n) => plain(n, 60));
    if (variants.length === 1 && !optionNames.some(Boolean)) {
      const v = variants[0];
      const s = variantInStore(v, storeId, currency);
      const sku = plain(v.sku, 64);
      mapped.push({ ...base, price: priced(s.price), available: s.available, ...(sku ? { sku } : {}), sale: { ...sale, variantId: v.variant_id } });
      continue;
    }
    const shown: MenuVariant[] = variants.map((v) => {
      const s = variantInStore(v, storeId, currency);
      const values = [v.option1_value, v.option2_value, v.option3_value].map((x) => plain(x, 60));
      const attributes = optionNames.map((n, k) => ({ name: n, value: values[k] })).filter((a) => a.name && a.value);
      const sku = plain(v.sku, 64);
      return { id: v.variant_id, name: values.filter(Boolean).join(" / ").slice(0, 120) || "Variant", price: priced(s.price), available: s.available, ...(sku ? { sku } : {}), ...(attributes.length ? { attributes } : {}) };
    });
    const prices = shown.filter((v) => v.available).map((v) => v.price).filter((p): p is number => p !== null);
    mapped.push({ ...base, price: prices.length ? Math.min(...prices) : null, available: shown.some((v) => v.available), variant_required: true, variants: shown, sale });
  }
  const items = mapped.sort((a, b) => a.name.localeCompare(b.name));
  const used = new Set(items.slice(0, MAX_ITEMS).flatMap((i) => i.category_ids));
  const categories = [...cats.values()]
    .filter((c) => used.has(c.id))
    .map((c) => ({ id: c.id, name: plain(c.name, 120) || "Menu" }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_CATEGORIES);
  return { currency, categories, items, truncated: items.length > MAX_ITEMS };
}

/** The menu as order/1 answers it, narrowed by `q` (every word in the name or description) and `category`. */
export function publicMenu(menu: Menu, search: { q?: string; category?: string } = {}) {
  const words = (search.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const found = menu.items.filter((i) => (!search.category || i.category_ids.includes(search.category)) && words.every((w) => `${i.name} ${i.description ?? ""}`.toLowerCase().includes(w)));
  const narrowed = Boolean(words.length || search.category);
  return {
    currency: menu.currency,
    minor_unit: true,
    prices_include_tax: true,
    categories: menu.categories,
    items: found.slice(0, MAX_ITEMS).map(({ sale: _sale, ...i }) => i),
    ...(found.length > MAX_ITEMS || (!narrowed && menu.truncated) ? { truncated: true } : {}),
  };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "sold_out" | "too_many_options" | "no_price" | "variant_required" };
export type PricedLine = {
  item: string;
  variant?: string;
  name: string;
  options: { id: string; name: string; price: number }[];
  quantity: number;
  unit_price: number;
  total: number;
  tax_rate?: number;
  /** What a receipt needs (never signed or shown). */
  receipt: { variantId: string; price: number; taxIds: string[]; tax?: { id: string; name: string; rate: number } };
};

/** A basket priced line by line from the menu, or the problems that stop it. */
export function priceBasket(menu: Menu, basket: Basket): { ok: true; lines: PricedLine[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const problems: Problem[] = [];
  const lines: PricedLine[] = [];
  basket.items.forEach((l, line) => {
    const no = (reason: Problem["reason"]) => void problems.push({ line, item: l.item, reason });
    const it = menu.items.find((i) => i.id === l.item);
    if (!it) return no("unknown_item");
    let price = it.price;
    let available = it.available;
    let variantId = it.sale.variantId;
    let name = it.name;
    if (it.variant_required) {
      if (!l.variant) return no("variant_required");
      const v = it.variants!.find((x) => x.id === l.variant);
      if (!v) return no("unknown_option");
      ({ price, available } = v);
      variantId = v.id;
      name = `${it.name} (${v.name})`.slice(0, 200);
    } else if (l.variant) return no("unknown_option");
    const options = it.option_groups.flatMap((g) => g.options);
    const chosen = l.options.map((id) => options.find((o) => o.id === id));
    if (chosen.some((o) => !o)) return no("unknown_option");
    for (const g of it.option_groups) if (chosen.filter((o) => g.options.includes(o!)).length > g.max) return no("too_many_options");
    if (!available) return no("sold_out");
    if (price === null || !variantId) return no("no_price");
    const unit = price + chosen.reduce((s, o) => s + o!.price, 0);
    lines.push({
      item: it.id,
      ...(it.variant_required ? { variant: variantId } : {}),
      name,
      options: chosen.map((o) => ({ id: o!.id, name: o!.name, price: o!.price })),
      quantity: l.quantity,
      unit_price: unit,
      total: unit * l.quantity,
      ...(it.tax_rate !== undefined ? { tax_rate: it.tax_rate } : {}),
      receipt: { variantId, price, taxIds: it.sale.taxIds, ...(it.sale.tax ? { tax: it.sale.tax } : {}) },
    });
  });
  if (problems.length) return { ok: false, problems };
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}

/**
 * The INCLUDED tax already in the prices, per tax, for the offer's information: `total × rate / (100 + rate)`, rounded
 * half up to a minor unit (the total itself is exact and is what is paid). A line with several included taxes adds
 * none here: how Loyverse splits them is not documented.
 */
export function includedTaxes(lines: PricedLine[]): { label: string; rate: number; amount: number; included: true }[] {
  const byTax = new Map<string, { label: string; rate: number; total: number }>();
  for (const l of lines) {
    const t = l.receipt.tax;
    if (!t) continue;
    const e = byTax.get(t.id) ?? { label: t.name, rate: t.rate, total: 0 };
    e.total += l.total;
    byTax.set(t.id, e);
  }
  return [...byTax.values()].map((e) => ({ label: e.label, rate: e.rate, amount: Math.round((e.total * e.rate) / (100 + e.rate)), included: true as const }));
}
