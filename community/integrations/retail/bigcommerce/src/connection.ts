/**
 * Connecting a BigCommerce store (`connect.kind: "fields"`, stay/1 §10): the store hash and the access token of a
 * store-level API account the merchant made in their own control panel (README: Connecting a store), checked with
 * BigCommerce (the store, its pickup location, the catalog and the orders it can read), then sealed with the few
 * settings into the connection token. Nothing is kept.
 */
import { AdapterError, bad, parseHours, priceable, validZone } from "../../../kit/src/index.ts";
import { BigCommerceClient, BigCommerceError, storeHash, type BLocation, type BStore } from "./bigcommerce.ts";

export type Address = { line1?: string; line2?: string; city?: string; state?: string; postal_code?: string; country?: string; phone?: string };
export type Connection = {
  /** The store hash: the store's id in every API path. */
  hash: string;
  /** The store-level API account's access token (X-Auth-Token). */
  token: string;
  name: string;
  currency: string;
  /** The store's setting: prices are entered with tax. Read again at every quote. */
  taxIncluded: boolean;
  timeZone: string;
  /** The pickup location (an inventory location): where an order is collected, and the address it is billed to. */
  locationId: number;
  address: Address;
  /** The store's country name, as BigCommerce writes it on an address. */
  countryName?: string;
  website?: string;
  /** Pickup hours (kit hours.ts parseHours syntax): the merchant's, else the location's operating hours. */
  hours?: string;
  /** Shortest time from now an order can be ready (minutes). */
  leadMinutes: number;
};

/** The OAuth scopes the API account needs, as BigCommerce names them. */
export const SCOPES = ["Products: read-only", "Orders: modify", "Information & settings: read-only", "Store inventory: read-only"];

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const clean = (v: unknown, max = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

export type Fields = { hash: string; token: string; locationId?: number; hours?: string; leadMinutes: number };

export function readFields(body: Record<string, unknown>): Fields {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const hash = storeHash(text(f, "store_hash"));
  if (!hash) throw bad("store_hash must be the store hash of your BigCommerce store, as in https://api.bigcommerce.com/stores/<store_hash>/v3/.");
  const token = text(f, "access_token");
  if (!token || token.length > 200 || /\s/.test(token)) throw bad("access_token is required: the access token of a store-level API account.");
  const loc = text(f, "location_id");
  const locationId = loc ? Number(loc) : undefined;
  if (loc && (!Number.isInteger(locationId) || (locationId as number) < 1)) throw bad("location_id must be the number of an inventory location.");
  const hours = text(f, "pickup_hours");
  if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 09:00-18:00; sat 10:00-16:00");
  const lead = text(f, "lead_minutes");
  const leadMinutes = lead ? Number(lead) : 60;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 7 * 24 * 60) throw bad(`lead_minutes must be a whole number from 0 to ${7 * 24 * 60}.`);
  return { hash, token, ...(locationId ? { locationId } : {}), ...(hours ? { hours } : {}), leadMinutes };
}

const WEEK = [
  ["mon", "monday"],
  ["tue", "tuesday"],
  ["wed", "wednesday"],
  ["thu", "thursday"],
  ["fri", "friday"],
  ["sat", "saturday"],
  ["sun", "sunday"],
] as const;

/** A location's operating hours in parseHours syntax, or undefined when it has none that can be read. */
export function hoursOf(l: BLocation): string | undefined {
  const parts: string[] = [];
  for (const [day, name] of WEEK) {
    const d = l.operating_hours?.[name];
    if (!d?.open || typeof d.opening !== "string" || typeof d.closing !== "string") continue;
    const close = d.closing === "00:00" ? "24:00" : d.closing.slice(0, 5);
    const part = `${day} ${d.opening.slice(0, 5)}-${close}`;
    if (parseHours(part)) parts.push(part);
  }
  const all = parts.join("; ");
  return all && parseHours(all) ? all : undefined;
}

/** The fields of POST /v1/connect, checked with BigCommerce, and the store they open. */
export async function connectStore(fields: Fields, client: BigCommerceClient): Promise<Omit<Connection, "hash" | "token" | "leadMinutes">> {
  let store: BStore | null;
  let locations: BLocation[];
  try {
    store = await client.call<BStore>("GET", "/v2/store");
    const filter = fields.locationId ? `location_id:in=${fields.locationId}` : "is_active=true";
    locations = (await client.page<BLocation>(`/v3/inventory/locations?${filter}&limit=50`)).rows;
    // The orders this account may read (Orders scope); a 204 is an empty list.
    await client.call("GET", "/v2/orders?limit=1");
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad(e.message.startsWith("BigCommerce refused") ? "BigCommerce refused this access token for this store hash." : e.message);
    if (e instanceof BigCommerceError) throw bad(e.status === 404 ? "No BigCommerce store answers to this store hash." : `BigCommerce did not open this store (${e.message}).`);
    throw e;
  }
  if (!store || typeof store !== "object") throw new AdapterError("upstream_unavailable", "BigCommerce's store information was not in the documented form.");
  const currency = String(store.currency ?? "");
  if (!priceable(currency)) throw bad(`The store's default currency (${currency || "none"}) cannot be priced exactly here.`);
  const location = fields.locationId
    ? locations.find((l) => l.id === fields.locationId)
    : locations.filter((l) => l.enabled !== false && (l.type_id ?? "PHYSICAL") === "PHYSICAL").sort((a, b) => a.id - b.id)[0];
  if (!location) throw bad(fields.locationId ? `There is no inventory location ${fields.locationId} in this store.` : "This store has no active physical location to pick orders up from.");
  if (location.enabled === false) throw bad(`Location ${location.id} is not active in BigCommerce.`);
  const a = location.address ?? {};
  const country = /^[A-Z]{2}$/.test(String(store.country_code)) ? String(store.country_code) : "";
  const address: Address = Object.fromEntries(
    Object.entries({ line1: clean(a.address1), line2: clean(a.address2), city: clean(a.city), state: clean(a.state, 60), postal_code: clean(a.zip, 20), country, phone: clean(a.phone, 40) || clean(store.phone, 40) }).filter(([, v]) => v),
  );
  // An order's billing address needs a ZIP code of two or more characters (Create Order).
  if ((address.postal_code ?? "").length < 2) throw bad(`Location ${location.id} (${clean(location.label, 60) || "pickup"}) needs a postal code in BigCommerce: an order is billed to the address where it is picked up.`);
  const zone = [location.time_zone, store.timezone?.name].find((z) => typeof z === "string" && validZone(z)) ?? "UTC";
  const website = typeof store.secure_url === "string" && /^https:\/\//.test(store.secure_url) ? store.secure_url.slice(0, 200) : undefined;
  const hours = fields.hours ?? hoursOf(location);
  return {
    name: clean(store.name, 80) || fields.hash,
    currency,
    taxIncluded: store.is_price_entered_with_tax === true,
    timeZone: zone,
    locationId: location.id,
    address,
    ...(clean(store.country) ? { countryName: clean(store.country, 60) } : {}),
    ...(website ? { website } : {}),
    ...(hours ? { hours } : {}),
  };
}


