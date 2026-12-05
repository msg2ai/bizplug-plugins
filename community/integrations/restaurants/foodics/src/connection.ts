/**
 * Connecting a Foodics business (`connect.kind: "fields"`, stay/1 §10): an access token of a Foodics app the business
 * authorized, and the branch that takes BizPlug's orders. Checked with Foodics (whoami: the token and its scopes;
 * settings: currency, tax setting, time zone; the branch: it receives online orders), then sealed with the few
 * settings into the connection token. Nothing is kept.
 */
import { AdapterError, bad, parseHours, priceable, validZone } from "../../../kit/src/index.ts";
import { FoodicsClient, FoodicsError, type FBranch, type FSettings, type FWhoami } from "./foodics.ts";
import type { FetchLike } from "../../../kit/src/index.ts";

export type Connection = {
  token: string;
  businessName: string;
  /** ISO 3166 alpha-2, from whoami. */
  country?: string;
  branchId: string;
  branchName: string;
  phone?: string;
  address?: string;
  currency: string;
  /** IANA zone: the field given, or the business's fixed offset as Etc/GMT±N. */
  timeZone: string;
  /** Only products of this menu group (Foodics: Menu > Groups), when given. */
  menuGroupId?: string;
  hours?: string;
  leadMinutes: number;
};

/** What the adapter does with a business, and the scopes Foodics documents for it (apidocs: Scopes; guides: Making Orders). */
export const SCOPES = ["general.read", "orders.limited.create"];
const DEFAULT_LEAD_MINUTES = 20;

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const clean = (v: unknown, max = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const FOODICS_ID = /^[A-Za-z0-9-]{1,64}$/;

/** "+03:00" as an IANA zone with that fixed offset (Etc/GMT-3: the sign is reversed in the Etc zones), whole hours only. */
export function zoneOfOffset(offset: unknown): string | null {
  const m = typeof offset === "string" ? /^([+-])(\d{2}):(\d{2})$/.exec(offset.trim()) : null;
  if (!m || m[3] !== "00") return null;
  const h = Number(m[2]);
  if (h > 14) return null;
  const zone = h === 0 ? "Etc/GMT" : `Etc/GMT${m[1] === "+" ? "-" : "+"}${h}`;
  return validZone(zone) ? zone : null;
}

export type Fields = { token: string; branch: string; menuGroupId?: string; timeZone?: string; hours?: string; leadMinutes: number };

export function readFields(body: Record<string, unknown>): Fields {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const token = text(f, "access_token");
  if (!token || token.length > 4000 || /\s/.test(token)) throw bad("A Foodics access token is required.");
  const branch = text(f, "branch");
  if (branch && (branch.length > 64 || !/^[A-Za-z0-9._-]+$/.test(branch))) throw bad("branch must be the branch's id or reference as Foodics shows it.");
  const menuGroupId = text(f, "menu_group_id");
  if (menuGroupId && !FOODICS_ID.test(menuGroupId)) throw bad("menu_group_id must be a Foodics menu group id.");
  const timeZone = text(f, "time_zone");
  if (timeZone && !validZone(timeZone)) throw bad("time_zone must be a time zone such as Asia/Riyadh or Asia/Qatar.");
  const hours = text(f, "pickup_hours");
  if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-thu 12:00-23:00; fri 13:00-23:30; sat-sun 12:00-23:00");
  const lead = text(f, "lead_minutes");
  const leadMinutes = lead ? Number(lead) : DEFAULT_LEAD_MINUTES;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 1440.");
  return { token, branch, ...(menuGroupId ? { menuGroupId } : {}), ...(timeZone ? { timeZone } : {}), ...(hours ? { hours } : {}), leadMinutes };
}

/** The branch the business named (its id or its reference), or its only branch that receives online orders. */
async function findBranch(c: FoodicsClient, wanted: string): Promise<FBranch> {
  let found: FBranch | null = null;
  if (wanted) {
    if (FOODICS_ID.test(wanted)) found = await c.branch(wanted).catch((e) => (e instanceof FoodicsError && e.status === 404 ? null : Promise.reject(e)));
    if (!found) found = (await c.branches({ reference: wanted })).find((b) => b.reference === wanted) ?? null;
    if (!found || found.deleted_at) throw bad(`Foodics has no branch ${wanted}.`);
  } else {
    const online = (await c.branches()).filter((b) => !b.deleted_at && b.receives_online_orders === true);
    if (online.length !== 1) throw bad(online.length ? "This business has several branches that receive online orders: give the branch's reference." : "No branch of this business receives online (API) orders: turn it on for a branch in the Foodics console.");
    found = online[0];
  }
  if (found.receives_online_orders !== true) throw bad("This branch does not receive online (API) orders: turn it on in the Foodics console (Branches > the branch > Receives online orders).");
  return found;
}

/** The fields of POST /v1/connect, checked with Foodics, and the business and branch they open. */
export async function connectBusiness(fields: Fields, api: string, fetchImpl: FetchLike): Promise<Omit<Connection, "token">> {
  const c = new FoodicsClient(api, fields.token, fetchImpl);
  let who: FWhoami;
  let settings: FSettings;
  let branch: FBranch;
  try {
    who = await c.whoami();
    const scopes = Array.isArray(who.scopes) ? who.scopes : [];
    const missing = SCOPES.filter((s) => !scopes.includes(s));
    if (missing.length) throw bad(`The Foodics app needs these scopes: ${missing.join(", ")}.`);
    if (who.business?.is_blocked === true) throw bad("Foodics says this business is blocked.");
    settings = await c.settings();
    branch = await findBranch(c, fields.branch);
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Foodics refused this access token, or the app lacks a scope it needs.");
    if (e instanceof FoodicsError) throw bad(`Foodics did not open this business (${e.message}).`);
    throw e;
  }
  const currency = String(settings.business_currency ?? "");
  if (!priceable(currency)) throw bad(`The business's currency (${currency || "none"}) cannot be priced exactly here.`);
  const timeZone = fields.timeZone ?? zoneOfOffset(settings.business_timezone);
  if (!timeZone) throw bad("Foodics gives this business's time zone as an offset that is not whole hours: give time_zone, such as Asia/Riyadh.");
  const country = /^[A-Z]{2}$/.test(String(who.business?.country_iso_code)) ? String(who.business!.country_iso_code) : undefined;
  const phone = clean(branch.phone, 40);
  const address = clean(branch.address, 200);
  return {
    businessName: clean(who.business?.name ?? settings.business_name, 80) || "Foodics",
    ...(country ? { country } : {}),
    branchId: branch.id,
    branchName: clean(branch.name, 80) || branch.id,
    ...(phone ? { phone } : {}),
    ...(address ? { address } : {}),
    currency,
    timeZone,
    ...(fields.menuGroupId ? { menuGroupId: fields.menuGroupId } : {}),
    ...(fields.hours ? { hours: fields.hours } : {}),
    leadMinutes: fields.leadMinutes,
  };
}
