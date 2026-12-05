/**
 * Odoo's saleable products as an order/1 menu (contracts/order-1.md §5), a basket checked against them, and its tax.
 *
 *   item        a product template (`product_tmpl_id`) with at least one active, saleable variant (`product.product`
 *               with `sale_ok`); its id is the template's id. A template with one variant and no attribute values is
 *               an item without variants, sold as that product
 *   variant     a `product.product` of the template: id the product's id, name and `attributes` from its
 *               `product_template_variant_value_ids` (Colour Black, Size M), `sku` its `default_code`
 *   price       `lst_price` (the sales price plus the variant's extra), in the company's currency, in minor units exactly
 *   categories  the internal category (`categ_id`), named by its last part ("All / Saleable" is "Saleable")
 *
 * Not set: `stock` (Odoo's sales orders do not stop at zero stock), `option_groups` (Odoo's optional products and
 * attribute extras are not add-ons of one line), `allergens`, `image_urls` (product images are served only to a
 * signed-in user unless published on the website).
 *
 * Tax: a product's customer taxes (`taxes_id`, of the connection's company), each a percentage (`amount_type:
 * "percent"`) that does not change the base of the next (`include_base_amount: false`), all included in the price
 * (`price_include`) or all added. Anything else (a fixed or group tax, a mix) is not priced here: the item has no
 * price and the quote says why, never a guessed figure.
 */
import { toMinor, type Basket } from "../../../kit/src/index.ts";
import { m2oId, m2oName, str, type OProduct, type OTax, type OValue } from "./odoo.ts";

export const MAX_ITEMS = 500;
const MAX_CATEGORIES = 100;

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

/** How a product is taxed: none, included in its price, added to it, or in a way not priced here. */
export type TaxMode = { mode: "none" } | { mode: "included" | "excluded"; taxes: { id: number; name: string; rate: number; per: bigint }[] } | { mode: "unsupported" };

/** A percentage in millionths of the amount (15 % is 150000n), when it has at most four decimals. */
const millionths = (amount: unknown): bigint | null => {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1000) return null;
  const scaled = amount * 10_000;
  const n = Math.round(scaled);
  return Math.abs(scaled - n) <= 1e-6 ? BigInt(n) : null;
};

export function taxModeOf(p: OProduct, taxes: Map<number, OTax>, companyId: number): TaxMode {
  const own = (p.taxes_id ?? []).map((id) => taxes.get(id)).filter((t): t is OTax => Boolean(t) && m2oId(t!.company_id) === companyId);
  if (!own.length) return { mode: "none" };
  const out: { id: number; name: string; rate: number; per: bigint }[] = [];
  for (const t of own) {
    const per = millionths(t.amount);
    if (t.amount_type !== "percent" || t.include_base_amount === true || per === null || typeof t.price_include !== "boolean") return { mode: "unsupported" };
    out.push({ id: t.id, name: text(t.name, 60) || "Tax", rate: t.amount as number, per });
  }
  const included = own.map((t) => t.price_include === true);
  if (included.some((x) => x !== included[0])) return { mode: "unsupported" };
  return { mode: included[0] ? "included" : "excluded", taxes: out };
}

/**
 * Whether the menu's prices include tax (one answer for the whole menu, as order/1 asks): as most taxed products are.
 * A product taxed the other way shows no price (it cannot be quoted) rather than a price read the wrong way.
 */
export function pricesIncludeTax(modes: TaxMode[]): boolean {
  const included = modes.filter((m) => m.mode === "included").length;
  return included > 0 && included >= modes.filter((m) => m.mode === "excluded").length;
}

export type MenuVariant = { id: string; name: string; price: number | null; available: boolean; sku?: string; attributes?: { name: string; value: string }[] };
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
  option_groups: [];
};
export type Category = { id: string; name: string };

/** A product's price as the menu may show it: exact, and taxed the way the whole menu says (else null). */
function shownPrice(p: OProduct, mode: TaxMode, included: boolean, currency: string): number | null {
  if (mode.mode === "unsupported") return null;
  if (mode.mode !== "none" && (mode.mode === "included") !== included) return null;
  return toMinor(p.lst_price, currency);
}

const variantName = (p: OProduct, values: Map<number, OValue>) =>
  text((p.product_template_variant_value_ids ?? []).map((id) => values.get(id)?.name).filter(Boolean).join(" / "), 120) || text(p.display_name, 120) || "Default";

/** Saleable products as the menu, grouped by template, in Odoo's order (by name). */
export function menuOf(products: OProduct[], values: Map<number, OValue>, taxes: Map<number, OTax>, companyId: number, currency: string): { categories: Category[]; items: MenuItem[]; prices_include_tax: boolean } {
  const modes = new Map(products.map((p) => [p.id, taxModeOf(p, taxes, companyId)]));
  const included = pricesIncludeTax([...modes.values()]);
  const groups = new Map<number, OProduct[]>();
  for (const p of products) {
    const t = m2oId(p.product_tmpl_id);
    if (t === null || !Number.isInteger(p.id)) continue;
    groups.set(t, [...(groups.get(t) ?? []), p]);
  }
  const categories = new Map<string, Category>();
  const items: MenuItem[] = [];
  for (const [tmpl, ps] of groups) {
    if (items.length >= MAX_ITEMS) break;
    const first = ps[0];
    const name = text(first.name, 120);
    if (!name) continue;
    const cat = m2oId(first.categ_id);
    if (cat !== null) categories.set(String(cat), { id: String(cat), name: text(m2oName(first.categ_id).split(" / ").pop(), 120) || "Products" });
    const description = text(str(first.description_sale), 1000);
    const base = { id: String(tmpl), name, ...(description ? { description } : {}), category_ids: cat !== null ? [String(cat)] : [], image_urls: [] as string[], option_groups: [] as [] };
    const single = ps.length === 1 && !(first.product_template_variant_value_ids ?? []).length;
    if (single) {
      const mode = modes.get(first.id)!;
      const price = shownPrice(first, mode, included, currency);
      const sku = text(str(first.default_code), 64);
      const rate = mode.mode !== "none" && mode.mode !== "unsupported" && mode.taxes.length === 1 ? mode.taxes[0].rate : undefined;
      items.push({ ...base, price, ...(rate !== undefined ? { tax_rate: rate } : {}), available: price !== null, ...(sku ? { sku } : {}) });
      continue;
    }
    const variants = ps.map((p): MenuVariant => {
      const price = shownPrice(p, modes.get(p.id)!, included, currency);
      const sku = text(str(p.default_code), 64);
      const attributes = (p.product_template_variant_value_ids ?? [])
        .map((id) => values.get(id))
        .filter((v): v is OValue => Boolean(v))
        .map((v) => ({ name: text(m2oName(v.attribute_id), 60), value: text(v.name, 60) }))
        .filter((a) => a.name && a.value)
        .slice(0, 5);
      return { id: String(p.id), name: variantName(p, values), price, available: price !== null, ...(sku ? { sku } : {}), ...(attributes.length ? { attributes } : {}) };
    });
    const priced = variants.map((v) => v.price).filter((x): x is number => x !== null);
    items.push({ ...base, price: priced.length ? Math.min(...priced) : null, available: priced.length > 0, variant_required: true, variants });
  }
  const used = new Set(items.flatMap((i) => i.category_ids));
  return { categories: [...categories.values()].filter((c) => used.has(c.id)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_CATEGORIES), items, prices_include_tax: included };
}

export type Problem = { line: number; item: string; reason: "unknown_item" | "unknown_option" | "no_price" | "variant_required" };
export type Line = { item: string; variant?: string; name: string; options: []; quantity: number; unit_price: number; total: number; tax_rate?: number; productId: number; description: string; mode: TaxMode };

/** A basket checked against the products as Odoo answers them now (active and saleable), priced line by line. */
export function checkBasket(products: OProduct[], values: Map<number, OValue>, taxes: Map<number, OTax>, companyId: number, basket: Basket, currency: string): { ok: true; lines: Line[]; subtotal: number } | { ok: false; problems: Problem[] } {
  const byTemplate = new Map<string, OProduct[]>();
  for (const p of products) {
    const t = m2oId(p.product_tmpl_id);
    if (t !== null) byTemplate.set(String(t), [...(byTemplate.get(String(t)) ?? []), p]);
  }
  const problems: Problem[] = [];
  const lines: Line[] = [];
  basket.items.forEach((l, line) => {
    const no = (reason: Problem["reason"]) => void problems.push({ line, item: l.item, reason });
    const ps = byTemplate.get(l.item);
    if (!ps?.length) return no("unknown_item");
    if (l.options.length) return no("unknown_option");
    const single = ps.length === 1 && !(ps[0].product_template_variant_value_ids ?? []).length;
    let p: OProduct | undefined;
    if (l.variant) {
      p = single ? undefined : ps.find((x) => String(x.id) === l.variant);
      if (!p) return no("unknown_option");
    } else {
      if (!single) return no("variant_required");
      p = ps[0];
    }
    const mode = taxModeOf(p, taxes, companyId);
    const unit = toMinor(p.lst_price, currency);
    if (unit === null || unit < 0 || mode.mode === "unsupported") return no("no_price");
    const title = text(p.name, 120);
    lines.push({
      item: l.item,
      ...(l.variant ? { variant: l.variant } : {}),
      name: single ? title : text(`${title} (${variantName(p, values)})`, 200),
      options: [],
      quantity: l.quantity,
      unit_price: unit,
      total: unit * l.quantity,
      ...(mode.mode !== "none" && mode.taxes.length === 1 ? { tax_rate: mode.taxes[0].rate } : {}),
      productId: p.id,
      description: text(p.display_name, 200) || title,
      mode,
    });
  });
  if (problems.length) return { ok: false, problems: problems.sort((a, b) => a.line - b.line) };
  return { ok: true, lines, subtotal: lines.reduce((s, l) => s + l.total, 0) };
}

/** Half up, as Odoo rounds money (float_round, HALF-UP), on whole numbers: num / den. */
const halfUp = (num: bigint, den: bigint) => (num >= 0n ? (2n * num + den) / (2n * den) : -((2n * -num + den) / (2n * den)));
const M = 1_000_000n;

export type Taxes = { included: boolean; taxes: { label: string; rate: number; amount: number; included: boolean }[]; total: number };

/**
 * The basket's tax, as Odoo works it out for percentages: per line and tax, rounded per line or once per tax over the
 * order (the company's `tax_calculation_rounding_method`). Added taxes are part of the total; included ones are
 * already in the prices (shown for information). A basket mixing included and added taxes: null.
 */
export function taxesOf(lines: Line[], rounding: "round_per_line" | "round_globally"): Taxes | null {
  const modes = new Set(lines.map((l) => l.mode.mode).filter((m) => m !== "none"));
  if (modes.has("unsupported") || modes.size > 1) return null;
  const included = modes.has("included");
  const subtotal = lines.reduce((s, l) => s + l.total, 0);
  // Per tax: the amounts rounded per line, and the exact sum as a fraction (rounded once, for round_globally).
  const sums = new Map<number, { label: string; rate: number; perLine: bigint; num: bigint; den: bigint }>();
  for (const l of lines) {
    if (l.mode.mode !== "included" && l.mode.mode !== "excluded") continue;
    const sumPer = l.mode.taxes.reduce((s, t) => s + t.per, 0n);
    for (const t of l.mode.taxes) {
      // Added: base × rate. Included: the price holds base × (1 + Σ rates), so tax = price × rate / (1 + Σ rates).
      const num = BigInt(l.total) * t.per;
      const den = included ? M + sumPer : M;
      const s = sums.get(t.id) ?? { label: t.name, rate: t.rate, perLine: 0n, num: 0n, den: 1n };
      s.perLine += halfUp(num, den);
      s.num = s.num * den + num * s.den;
      s.den = s.den * den;
      sums.set(t.id, s);
    }
  }
  const taxes = [...sums.values()].map((s) => ({ label: s.label, rate: s.rate, amount: Number(rounding === "round_globally" ? halfUp(s.num, s.den) : s.perLine), included }));
  const added = included ? 0 : taxes.reduce((x, t) => x + t.amount, 0);
  return { included, taxes, total: subtotal + added };
}
