/**
 * Connecting a Tilby shop (`connect.kind: "fields"`, stay/1 §10): the shop owner's static API token (Tilby issues one
 * per shop, bound to the integration's certified Client ID), checked with GET /sessions/me, then sealed with the few
 * settings into the connection token. Nothing is kept here: the token is the connection.
 */
import { AdapterError, bad, type FetchLike } from "../../../kit/src/index.ts";
import { TilbyClient, TilbyError, type TilbySession } from "./tilby.ts";
import { parseHours, validZone } from "./time.ts";

export type Connection = {
  /** The shop's static Tilby token. */
  token: string;
  shopId: number;
  shopName: string;
  /** Who a sale is made by (Tilby requires a seller): the token's own user. */
  sellerId: number;
  sellerName: string;
  /** The price list (1 to 10) online orders are priced from. */
  priceList: number;
  /** The restaurant's IANA time zone: Tilby's times are local and the API names no zone. */
  timeZone: string;
  /** Pickup hours as typed (time.ts parseHours), when given. */
  hours?: string;
  /** Shortest time from now an order can be ready, or a table reserved (minutes). */
  leadMinutes: number;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

export const sellerName = (s: TilbySession) => [s.first_name, s.last_name].filter((x) => typeof x === "string" && x.trim()).join(" ").trim() || s.username || "BizPlug";

/** The fields of POST /v1/connect, checked, and the shop they open. */
export async function connectShop(body: Record<string, unknown>, api: string, fetchImpl: FetchLike, defaults: { leadMinutes: number }): Promise<Connection> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const token = text(f, "api_token");
  if (!token || token.length > 1000 || /\s/.test(token)) throw bad("A Tilby API token is required.");
  const priceList = text(f, "price_list") ? Number(text(f, "price_list")) : 1;
  if (!Number.isInteger(priceList) || priceList < 1 || priceList > 10) throw bad("price_list must be a number from 1 to 10.");
  const timeZone = text(f, "time_zone") || "Europe/Rome";
  if (!validZone(timeZone)) throw bad("time_zone must be a time zone such as Europe/Rome.");
  const hours = text(f, "pickup_hours");
  if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30");
  const leadText = text(f, "lead_minutes");
  const leadMinutes = leadText ? Number(leadText) : defaults.leadMinutes;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 1440.");
  let session: TilbySession;
  try {
    session = await new TilbyClient(api, token, fetchImpl).session();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Tilby refused this token.");
    if (e instanceof TilbyError) throw bad(`Tilby did not open a session with this token (${e.status}).`);
    throw e;
  }
  return { token, shopId: session.shop.id, shopName: (session.shop.name ?? `Shop ${session.shop.id}`).slice(0, 80), sellerId: session.id, sellerName: sellerName(session).slice(0, 80), priceList, timeZone, ...(hours ? { hours } : {}), leadMinutes };
}
