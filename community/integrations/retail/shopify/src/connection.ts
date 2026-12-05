/**
 * Connecting a Shopify store (`connect.kind: "fields"`, stay/1 §10): the store's address and the credentials of an app
 * the merchant made for their own store (README: Connecting a store), checked with Shopify (a token, the app's scopes,
 * the shop's currency and tax setting), then sealed with the few settings into the connection token. Nothing is kept.
 */
import { AdapterError, bad, parseHours, priceable, validZone } from "../../../kit/src/index.ts";
import { Q, ShopifyClient, ShopifyError, shopDomain, type Auth, type SShop } from "./shopify.ts";

export type Address = { line1?: string; line2?: string; city?: string; postal_code?: string; province?: string; country?: string; phone?: string };
export type Connection = {
  /** name.myshopify.com */
  shop: string;
  auth: Auth;
  name: string;
  currency: string;
  /** The shop's own setting (Settings > Taxes and duties): prices include tax. Read again at every quote. */
  taxesIncluded: boolean;
  timeZone: string;
  /** The shop's address (Settings > General): where an order is picked up, and what Shopify taxes it by. */
  address: Address;
  website?: string;
  /** Pickup hours as typed (kit hours.ts parseHours), when given. */
  hours?: string;
  /** Shortest time from now an order can be ready (minutes). */
  leadMinutes: number;
  /** How long a draft order holds its items in stock for the shop to confirm it (hours; 0: not held). */
  reserveHours: number;
};

/** What the adapter does with a store, and the access scopes it needs for it. */
export const SCOPES = ["read_products", "read_inventory", "write_draft_orders", "read_orders"];

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const secret = (v: string, what: string) => {
  if (!v || v.length > 300 || /\s/.test(v)) throw bad(`${what} is required.`);
  return v;
};

/** A whole number from a field, within its bounds, or the default when the field is empty. */
const whole = (f: Record<string, unknown>, k: string, dflt: number, max: number) => {
  const t = text(f, k);
  const n = t ? Number(t) : dflt;
  if (!Number.isInteger(n) || n < 0 || n > max) throw bad(`${k} must be a whole number from 0 to ${max}.`);
  return n;
};

export function readFields(body: Record<string, unknown>): { shop: string; auth: Auth; hours?: string; leadMinutes: number; reserveHours: number } {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const shop = shopDomain(text(f, "shop_domain"));
  if (!shop) throw bad("shop_domain must be the store's Shopify address, such as your-store.myshopify.com.");
  const token = text(f, "admin_token");
  const clientId = text(f, "client_id");
  let auth: Auth;
  if (clientId) auth = { kind: "client", clientId: secret(clientId, "client_id"), clientSecret: secret(text(f, "client_secret"), "The app's client secret") };
  else if (token) auth = { kind: "token", token: secret(token, "admin_token") };
  else throw bad("Give the app's client ID and client secret (an app from Shopify's Dev Dashboard), or a legacy custom app's Admin API access token.");
  const hours = text(f, "pickup_hours");
  if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 09:00-18:00; sat 10:00-16:00");
  return { shop, auth, ...(hours ? { hours } : {}), leadMinutes: whole(f, "lead_minutes", 60, 7 * 24 * 60), reserveHours: whole(f, "reserve_hours", 24, 14 * 24) };
}

const clean = (v: unknown, max = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

export function addressOf(s: SShop): Address {
  const a = s.billingAddress ?? {};
  const out: Address = { line1: clean(a.address1), line2: clean(a.address2), city: clean(a.city), postal_code: clean(a.zip, 20), province: clean(a.provinceCode, 10), country: /^[A-Z]{2}$/.test(String(a.countryCodeV2)) ? String(a.countryCodeV2) : "", phone: clean(a.phone, 40) };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as Address;
}

/** The fields of POST /v1/connect, checked with Shopify, and the store they open. */
export async function connectStore(fields: ReturnType<typeof readFields>, client: (shop: string, auth: Auth) => ShopifyClient): Promise<Omit<Connection, "shop" | "auth" | "hours" | "leadMinutes" | "reserveHours">> {
  const c = client(fields.shop, fields.auth);
  let shop: SShop;
  let scopes: string[];
  try {
    const s = await c.gql<{ currentAppInstallation?: { accessScopes?: { handle?: string }[] } }>(Q.scopes);
    scopes = (s.currentAppInstallation?.accessScopes ?? []).map((x) => String(x.handle));
    shop = (await c.gql<{ shop?: SShop }>(Q.shop)).shop ?? {};
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad(fields.auth.kind === "client" ? "Shopify refused the app's client ID or secret, or the app is not installed on this store." : "Shopify refused this access token.");
    if (e instanceof ShopifyError) throw bad(`Shopify did not open this store (${e.message}).`);
    throw e;
  }
  // write_x includes read_x (Shopify's access scopes).
  const has = (s: string) => scopes.includes(s) || (s.startsWith("read_") && scopes.includes(s.replace(/^read_/, "write_")));
  const missing = SCOPES.filter((s) => !has(s));
  if (missing.length) throw bad(`The app needs these access scopes in Shopify: ${missing.join(", ")}.`);
  const currency = String(shop.currencyCode ?? "");
  if (!priceable(currency)) throw bad(`The store's currency (${currency || "none"}) cannot be priced exactly here.`);
  const timeZone = shop.ianaTimezone && validZone(shop.ianaTimezone) ? shop.ianaTimezone : "UTC";
  const website = typeof shop.url === "string" && /^https:\/\//.test(shop.url) ? shop.url.slice(0, 200) : undefined;
  return { name: clean(shop.name, 80) || fields.shop, currency, taxesIncluded: shop.taxesIncluded === true, timeZone, address: addressOf(shop), ...(website ? { website } : {}) };
}
