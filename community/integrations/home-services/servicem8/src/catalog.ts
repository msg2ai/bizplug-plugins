/**
 * ServiceM8's materials (its price list of items, services and labour rates), as quote/1 services
 * (contracts/quote-1.md §5).
 *
 * A material has a name, a description, one price (text, the account's currency), whether that price includes tax
 * (`price_includes_taxes`), and whether it is stock that is counted (`item_is_inventoried`). It has no starting
 * price, unit name, quantity range or add-on. So, documented in the README for the business:
 *
 *   services only     stock items (inventoried) are priced on the business's own quote and left out
 *   on_request        a price of 0, empty, or one this currency cannot carry exactly is priced on request (a visit)
 *   one tax basis     quote/1 says once whether prices include tax. The basis most priced materials use wins; a
 *                     material on the other basis is priced on request, never converted
 *   from              a description that starts with "From" or "Starting at" makes the price a starting price
 *   per_unit          a name ending "per <unit>" or "/ <unit>" ("Window cleaning per window"): the price is per unit
 *   add-ons           a material named "Add-on: <name>" is offered as an add-on of every service, once per line
 *
 * Ids are ServiceM8's own uuids, which quote/1's id pattern takes as they are.
 */
import { SERVICE_ID, plain, toMinor, type QuoteAddOn, type QuoteService } from "../../../kit/src/index.ts";
import type { Material } from "./system.ts";

export const MAX_SERVICES = 500;
const ADD_ON = /^\s*add[\s-]?on\s*[:\-–]\s*/i;
const FROM = /^\s*(from|starting at|starting from)\b/i;
const PER = /\s+(?:per|\/)\s*([a-z0-9][a-z0-9 .,']{0,30})$/i;

export type Catalog = { services: QuoteService[]; addOns: QuoteAddOn[]; taxIncluded: boolean; byId: Map<string, Material> };

export function mapCatalog(materials: Material[], currency: string): Catalog {
  const usable = materials.filter((m) => !m.item_is_inventoried && SERVICE_ID.test(m.uuid) && plain(m.name, 120));
  const priced = usable.filter((m) => (toMinor(m.price, currency) ?? 0) > 0);
  const inclusive = priced.filter((m) => m.price_includes_taxes).length;
  const taxIncluded = inclusive * 2 > priced.length;
  const amountOf = (m: Material) => {
    const minor = toMinor(m.price, currency);
    return minor !== null && minor > 0 && m.price_includes_taxes === taxIncluded ? minor : null;
  };

  const addOns: QuoteAddOn[] = [];
  const services: QuoteService[] = [];
  const byId = new Map<string, Material>();
  for (const m of usable) {
    if (byId.has(m.uuid)) continue;
    byId.set(m.uuid, m);
    const amount = amountOf(m);
    if (ADD_ON.test(m.name)) {
      const name = plain(m.name.replace(ADD_ON, ""), 120);
      if (name && amount !== null) addOns.push({ id: m.uuid, name, price: { model: "fixed", amount } });
      continue;
    }
    const description = plain(m.item_description, 1000);
    const per = PER.exec(m.name);
    const unit = per ? plain(per[1], 40) : "";
    services.push({
      id: m.uuid,
      name: plain(m.name, 120),
      ...(description ? { description } : {}),
      price: { model: amount === null ? "on_request" : FROM.test(m.item_description ?? "") ? "from" : per ? "per_unit" : "fixed", amount, ...(unit ? { unit } : {}) },
      available: true,
    });
  }
  services.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  const list = services.slice(0, MAX_SERVICES);
  // Every service offers the same add-ons: ServiceM8 does not link one material to another.
  return { services: addOns.length ? list.map((s) => ({ ...s, add_ons: addOns.slice(0, 20) })) : list, addOns, taxIncluded, byId };
}
