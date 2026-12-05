/**
 * Connecting a WooCommerce store (`connect.kind: "fields"`, stay/1 §10): the store's address and a REST API key its
 * admin made (README: Connecting a store), checked with the store (its settings, which way it takes the key), then
 * sealed with the few settings into the connection token. Nothing is kept.
 *
 * Unlike a booking system's fixed address, a store's address is the merchant's: the adapter calls it with a key, so
 * it must be a public https address. Its name is resolved when connecting and refused when it points into a private
 * network (this machine, a LAN, a cloud's metadata address); calls never follow a redirect.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AdapterError, bad, isLocalHost, type FetchLike, parseHours, publicHttps, validZone } from "../../../kit/src/index.ts";
import { WooClient, WooError, type WooAuth, type WSetting } from "./woo.ts";

export type Lookup = (host: string) => Promise<string[]>;
export const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

export type Connection = {
  /** https://shop.example (or https://example.com/shop): the store's address, without a trailing slash. */
  store: string;
  auth: WooAuth;
  name: string;
  timeZone: string;
  /** The status a new order is made in: on-hold (stock reduced, the shop confirms) or pending (pending payment). */
  orderStatus: "on-hold" | "pending";
  hours?: string;
  leadMinutes: number;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** True for an address a store may not be at: loopback, private, link-local, carrier-grade NAT, unspecified, multicast. */
export function privateAddress(ip: string): boolean {
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const s = ip.toLowerCase();
  return s === "::" || s === "::1" || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s);
}

/** The store's address as the adapter calls it: https, no user, port, query or fragment; http only on this machine in development. */
export function storeUrl(v: string, local: boolean): string | null {
  const raw = v.trim();
  let u: URL | null = publicHttps(raw);
  if (!u && local) {
    try {
      const x = new URL(raw);
      if (x.protocol === "http:" && isLocalHost(x.hostname)) u = x;
    } catch {
      /* not an address */
    }
  }
  if (!u || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, "").replace(/\/wp-json(?:\/.*)?$/, "")}`;
}

export function readFields(body: Record<string, unknown>, local: boolean) {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const store = storeUrl(text(f, "store_url"), local);
  if (!store) throw bad("store_url must be the store's https address, such as https://shop.example.");
  const key = text(f, "consumer_key");
  const secret = text(f, "consumer_secret");
  if (!/^ck_[A-Za-z0-9]{16,64}$/.test(key)) throw bad("consumer_key must be a WooCommerce REST API consumer key (ck_...).");
  if (!/^cs_[A-Za-z0-9]{16,64}$/.test(secret)) throw bad("consumer_secret must be a WooCommerce REST API consumer secret (cs_...).");
  const status = text(f, "order_status") || "on-hold";
  if (status !== "on-hold" && status !== "pending") throw bad("order_status must be on-hold or pending.");
  const hours = text(f, "pickup_hours");
  if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 09:00-18:00; sat 10:00-16:00");
  const lead = text(f, "lead_minutes");
  const leadMinutes = lead ? Number(lead) : 60;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 7 * 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 10080.");
  const zone = text(f, "time_zone");
  if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as Europe/London.");
  return { store, key, secret, orderStatus: status as Connection["orderStatus"], ...(hours ? { hours } : {}), leadMinutes, ...(zone ? { zone } : {}) };
}

/** WordPress's time zone: its name, or a whole-hour offset as Etc/GMT±h; else UTC. */
export function zoneOf(site: { timezone_string?: string; gmt_offset?: number | string } | null): string {
  const name = site?.timezone_string?.trim();
  if (name && validZone(name)) return name;
  const off = Number(site?.gmt_offset);
  if (Number.isInteger(off) && off !== 0 && Math.abs(off) <= 12) return `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`;
  return "UTC";
}

/**
 * The store at that address, opened with the key: Basic auth first, the query string if the server dropped the
 * header. Answers the auth that worked and the store's general settings.
 */
export async function openStore(fields: ReturnType<typeof readFields>, opts: { fetch: FetchLike; lookup: Lookup; local: boolean }): Promise<{ auth: WooAuth; general: WSetting[]; name: string; timeZone: string }> {
  const host = new URL(fields.store).hostname;
  if (!opts.local || !isLocalHost(host)) {
    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await opts.lookup(host);
    } catch {
      throw bad("The store's address does not resolve.");
    }
    if (!addresses.length || addresses.some(privateAddress)) throw bad("The store's address is not a public one.");
  }
  let general: WSetting[] | null = null;
  let auth: WooAuth = { key: fields.key, secret: fields.secret, inQuery: false };
  for (const inQuery of [false, true]) {
    auth = { key: fields.key, secret: fields.secret, inQuery };
    try {
      general = await new WooClient(fields.store, auth, opts.fetch).get<WSetting[]>("/settings/general");
      break;
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") continue;
      if (e instanceof WooError) throw bad(`No WooCommerce REST API answers at this address (${e.status}${e.code ? ` ${e.code}` : ""}).`);
      if (e instanceof AdapterError) throw bad(`The store did not answer as WooCommerce does (${e.message})`);
      throw e;
    }
  }
  if (!Array.isArray(general)) throw bad("WooCommerce refused this API key (check it is a Read/Write key of this store).");
  const site = await new WooClient(fields.store, auth, opts.fetch).site();
  const name = (typeof site?.name === "string" ? site.name.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80) : "") || host;
  return { auth, general, name, timeZone: fields.zone ?? zoneOf(site) };
}
