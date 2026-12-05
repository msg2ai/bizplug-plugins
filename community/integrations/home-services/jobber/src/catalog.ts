/**
 * Jobber's products and services, as quote/1 services (contracts/quote-1.md §5).
 *
 * Jobber has a price per item (`defaultUnitCost`, before tax), whether it is taxable, whether quantities apply
 * (`quantityRange`) and whether it is a product or a service; it has no notion of a starting price, a unit name or
 * an add-on. So, documented in the README for the business:
 *
 *   services only     products (materials) are priced on the business's own quote and left out; so are items
 *                     marked not visible
 *   on_request        a price of 0, or one this currency cannot carry exactly, is priced on request (a visit)
 *   from              a description that starts with "From" or "Starting at" makes the price a starting price
 *   per_unit          quantities enabled in Jobber, or a name ending "per <unit>" or "/ <unit>" ("Lawn mowing per
 *                     1,000 sq ft"): the price is per unit, between Jobber's minimum and maximum quantity
 *   add-ons           an item named "Add-on: <name>" (product or service) is offered as an add-on of every service,
 *                     once per line at its price
 *
 * Ids: Jobber's are base64 global ids ("Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvMTIz" for
 * gid://Jobber/ProductOrService/123), which quote/1's id pattern does not take; a service's id is `svc-<n>` from the
 * gid's number, or `svc-<16 hex>` of its hash when it is not one. Both are stable, and the adapter maps them back.
 */
import { createHash } from "node:crypto";
import { plain, toMinor, type QuoteAddOn, type QuoteService } from "../../../kit/src/index.ts";
import type { JobberProduct } from "./jobber.ts";

export const MAX_SERVICES = 500;
const ADD_ON = /^\s*add[\s-]?on\s*[:\-–]\s*/i;
const FROM = /^\s*(from|starting at|starting from)\b/i;
const PER = /\s+(?:per|\/)\s*([a-z0-9][a-z0-9 .,']{0,30})$/i;

/** quote/1's id for a Jobber id. */
export function serviceId(jobberId: string): string {
  let gid = "";
  try {
    gid = Buffer.from(jobberId, "base64").toString("utf8");
  } catch {
    gid = "";
  }
  const n = /^gid:\/\/Jobber\/ProductOrService\/(\d{1,18})$/.exec(gid)?.[1];
  return n ? `svc-${n}` : `svc-${createHash("sha256").update(jobberId).digest("hex").slice(0, 16)}`;
}

const isProduct = (p: JobberProduct) => typeof p.category === "string" && /product/i.test(p.category);

/** The catalog a connection offers: services, and add-ons offered with every one. */
export function mapCatalog(items: JobberProduct[], currency: string): { services: QuoteService[]; addOns: QuoteAddOn[] } {
  const addOns: QuoteAddOn[] = [];
  const services: QuoteService[] = [];
  const seen = new Set<string>();
  for (const p of items) {
    if (!p || typeof p.id !== "string" || typeof p.name !== "string" || p.visible === false) continue;
    const id = serviceId(p.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const amount = typeof p.defaultUnitCost === "number" && p.defaultUnitCost > 0 ? toMinor(p.defaultUnitCost, currency) : null;
    if (ADD_ON.test(p.name)) {
      const name = plain(p.name.replace(ADD_ON, ""), 120);
      if (name && amount !== null) addOns.push({ id, name, price: { model: "fixed", amount } });
      continue;
    }
    if (isProduct(p)) continue;
    const description = plain(p.description, 1000);
    const per = PER.exec(p.name);
    const q = p.quantityRange;
    const min = q?.quantityEnabled && Number.isInteger(q.minQuantity) && (q.minQuantity as number) >= 1 ? (q.minQuantity as number) : undefined;
    const max = q?.quantityEnabled && Number.isInteger(q.maxQuantity) && (q.maxQuantity as number) >= (min ?? 1) ? Math.min(q.maxQuantity as number, 100_000) : undefined;
    const perUnit = Boolean(per) || Boolean(q?.quantityEnabled);
    const model = amount === null ? "on_request" : FROM.test(p.description ?? "") ? "from" : perUnit ? "per_unit" : "fixed";
    services.push({
      id,
      name: plain(p.name, 120) || "Service",
      ...(description ? { description } : {}),
      price: {
        model,
        amount,
        ...(per ? { unit: plain(per[1], 40) } : {}),
        ...(min !== undefined ? { min_quantity: min } : {}),
        ...(max !== undefined ? { max_quantity: max } : {}),
      },
      ...(typeof p.durationMinutes === "number" && p.durationMinutes > 0 ? { duration_minutes: Math.round(p.durationMinutes) } : {}),
      ...(typeof p.taxable === "boolean" ? { taxable: p.taxable } : {}),
      available: true,
    });
  }
  services.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  const list = services.slice(0, MAX_SERVICES);
  // Every service offers the same add-ons: Jobber does not link one item to another.
  return { services: addOns.length ? list.map((s) => ({ ...s, add_ons: addOns.slice(0, 20) })) : list, addOns };
}
