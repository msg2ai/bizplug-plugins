/**
 * WooCommerce's tax, worked out the way WooCommerce documents it, for a pickup at the store's own address
 * (https://woocommerce.com/document/setting-up-taxes-in-woocommerce/; the REST API's /taxes and /settings/tax):
 *
 *   which rates   the rates of the item's tax class whose country, state, postcodes and cities match the store's base
 *                 address (empty matches anything; a postcode may end in * or be a range 90210...90299); of each
 *                 priority only the first matching rate (by its order) applies
 *   added         prices before tax: each rate's tax on the line total, A × rate / 100
 *   included      prices with tax: the tax in the line total, A × rate / (100 + the sum of the rates)
 *   rounding      per line, half up to the currency's minor unit, unless the store rounds at subtotal
 *
 * A compound rate (tax on tax) is not worked out here: a basket that needs one is not quoted. Everything is exact
 * integer arithmetic: a rate is read from its text ("8.8750") as ten-thousandths of a percent.
 */

export type WooRate = {
  id: number;
  country?: string;
  state?: string;
  postcode?: string;
  city?: string;
  postcodes?: string[];
  cities?: string[];
  rate?: string;
  name?: string;
  priority?: number;
  compound?: boolean;
  shipping?: boolean;
  order?: number;
  class?: string;
};
export type Base = { country: string; state: string; postcode: string; city: string };
export type Applied = { id: number; name: string; rate: number; e4: number };

/** A rate's percentage in ten-thousandths ("8.8750" gives 88750), or null when it is not a plain decimal. */
export function rateE4(v: unknown): number | null {
  const m = typeof v === "string" ? /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(v.trim()) : null;
  return m ? Number(m[1]) * 10_000 + Number((m[2] ?? "").padEnd(4, "0")) : null;
}

const norm = (s: unknown) => (typeof s === "string" ? s.trim().toUpperCase().replace(/\s+/g, "") : "");

/** A store postcode against one of WooCommerce's patterns: exact, a prefix ending in *, or a numeric range a...b. */
export function postcodeMatches(pattern: string, postcode: string): boolean {
  const p = norm(pattern);
  const pc = norm(postcode);
  if (!p) return true;
  if (p.endsWith("*")) return pc.startsWith(p.slice(0, -1));
  const range = /^(\d+)\.\.\.(\d+)$/.exec(p);
  if (range) return /^\d+$/.test(pc) && Number(pc) >= Number(range[1]) && Number(pc) <= Number(range[2]);
  return p === pc;
}

/**
 * The rates of one tax class (WooCommerce's slug: "standard", "reduced-rate"...) at the store's base address, or
 * null when one of them is compound.
 */
export function ratesFor(rates: WooRate[], base: Base, taxClass: string): Applied[] | null {
  const cls = taxClass || "standard";
  const matching = rates
    .filter((r) => (r.class || "standard") === cls)
    .filter((r) => !norm(r.country) || norm(r.country) === norm(base.country))
    .filter((r) => !norm(r.state) || norm(r.state) === norm(base.state))
    .filter((r) => {
      const codes = r.postcodes?.length ? r.postcodes : r.postcode ? r.postcode.split(";") : [];
      return !codes.length || codes.some((c) => postcodeMatches(c, base.postcode));
    })
    .filter((r) => {
      const cities = r.cities?.length ? r.cities : r.city ? r.city.split(";") : [];
      return !cities.length || cities.some((c) => norm(c) === norm(base.city));
    })
    .sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1) || (a.order ?? 0) - (b.order ?? 0) || a.id - b.id);
  const out: Applied[] = [];
  const priorities = new Set<number>();
  for (const r of matching) {
    const pr = r.priority ?? 1;
    if (priorities.has(pr)) continue;
    priorities.add(pr);
    if (r.compound) return null;
    const e4 = rateE4(r.rate);
    if (e4 === null) return null;
    out.push({ id: r.id, name: String(r.name ?? "Tax").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40) || "Tax", rate: e4 / 10_000, e4 });
  }
  return out;
}

/** num / den rounded half up, exactly (both positive). */
const halfUp = (num: bigint, den: bigint) => (2n * num + den) / (2n * den);

/**
 * Each rate's tax on one line total (minor units): added on top, or included in it. Unrounded as a fraction
 * [num, den], so a store that rounds at subtotal can add them first.
 */
export function lineTax(total: number, rates: Applied[], included: boolean): [bigint, bigint][] {
  const a = BigInt(total);
  const sum = rates.reduce((s, r) => s + BigInt(r.e4), 0n);
  return rates.map((r) => (included ? [a * BigInt(r.e4), 1_000_000n + sum] : [a * BigInt(r.e4), 1_000_000n]));
}

export type TaxLine = { id: number; label: string; rate: number; amount: number };

/**
 * The taxes of a basket, per rate: `lines` each a line total and its rates. Rounded per line (WooCommerce's default)
 * or once per rate over the basket (`roundAtSubtotal`).
 */
export function basketTaxes(lines: { total: number; rates: Applied[] }[], included: boolean, roundAtSubtotal: boolean): TaxLine[] {
  const byRate = new Map<number, { rate: Applied; rounded: bigint; num: bigint; den: bigint }>();
  for (const l of lines)
    lineTax(l.total, l.rates, included).forEach(([num, den], i) => {
      const r = l.rates[i];
      const g = byRate.get(r.id) ?? { rate: r, rounded: 0n, num: 0n, den: 1n };
      if (roundAtSubtotal) {
        // Added as fractions, rounded once.
        g.num = g.num * den + num * g.den;
        g.den *= den;
      } else g.rounded += halfUp(num, den);
      byRate.set(r.id, g);
    });
  return [...byRate.values()]
    .map((g) => ({ id: g.rate.id, label: `${g.rate.name} ${g.rate.rate}%`, rate: g.rate.rate, amount: Number(roundAtSubtotal ? halfUp(g.num, g.den) : g.rounded) }))
    .filter((t) => t.amount > 0)
    .sort((a, b) => a.id - b.id);
}
