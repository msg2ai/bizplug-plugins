/**
 * Connecting an Odoo database (`connect.kind: "fields"`, stay/1 §10): its address, its database name, the login and an
 * API key of the user the adapter acts as. Checked with Odoo (which API answers, the user, the company, its currency),
 * then sealed with the few settings into the connection token. Nothing is kept.
 */
import { AdapterError, bad, minorDigits, parseHours, priceable, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { m2oId, OdooClient, OdooError, odooUrl, str, type Transport } from "./odoo.ts";

export type Address = { line1?: string; line2?: string; city?: string; postal_code?: string; country?: string; phone?: string };
export type Connection = {
  /** https://host of the Odoo server. */
  url: string;
  /** The database name, when given (needed for /jsonrpc, and for json2 on a server with several databases). */
  db?: string;
  key: string;
  transport: Transport;
  /** The user's company: its currency, address and taxes. */
  companyId: number;
  name: string;
  currency: string;
  timeZone: string;
  address: Address;
  website?: string;
  hours?: string;
  leadMinutes: number;
};

export type Fields = { url: string; db?: string; login?: string; key: string; hours?: string; leadMinutes: number };

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const clean = (v: unknown, max = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

export function readFields(body: Record<string, unknown>): Fields {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const url = odooUrl(text(f, "odoo_url"));
  if (!url) throw bad("odoo_url must be your Odoo's https address, such as https://mycompany.odoo.com.");
  const db = text(f, "database");
  if (db && !/^[A-Za-z0-9_.-]{1,63}$/.test(db)) throw bad("database must be the Odoo database's name (letters, digits, _ . -).");
  const login = text(f, "login");
  if (login.length > 200 || /[\s]/.test(login)) throw bad("login must be the Odoo user's login, usually an email address.");
  const key = text(f, "api_key");
  if (!key || key.length > 200 || /\s/.test(key)) throw bad("An Odoo API key is required.");
  const hours = text(f, "pickup_hours");
  if (hours && (hours.length > 300 || !parseHours(hours))) throw bad("pickup_hours must read like: mon-fri 09:00-18:00; sat 10:00-16:00");
  const lead = text(f, "lead_minutes");
  const leadMinutes = lead ? Number(lead) : 60;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 7 * 24 * 60) throw bad("lead_minutes must be a whole number from 0 to 10080.");
  return { url, ...(db ? { db } : {}), ...(login ? { login } : {}), key, ...(hours ? { hours } : {}), leadMinutes };
}

/**
 * Which way in Odoo answers, and as which user: json2 first (Odoo 19 and later: `res.users/context_get` gives the user
 * id); where /json/2 does not exist, /jsonrpc with the database, login and key (`common.authenticate`).
 */
async function openTransport(f: Fields, fetchImpl: FetchLike): Promise<{ transport: Transport; uid: number; tz: string }> {
  const json2 = new OdooClient({ url: f.url, db: f.db, key: f.key, transport: { kind: "json2" }, fetch: fetchImpl });
  try {
    const ctx = await json2.call<{ uid?: unknown; tz?: unknown }>("res.users", "context_get");
    if (!Number.isInteger(ctx?.uid)) throw new AdapterError("upstream_unavailable", "Odoo's answer was not in the documented form.");
    return { transport: { kind: "json2" }, uid: ctx.uid as number, tz: str(ctx.tz) };
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Odoo refused this API key.");
    if (!(e instanceof OdooError && e.code === "missing")) throw e instanceof OdooError ? bad(`Odoo refused the connection (${e.message}).`) : e;
  }
  // An Odoo before 19: the external JSON-RPC API, which needs the database and the login.
  if (!f.db || !f.login) throw bad("This Odoo has no JSON-2 API (Odoo 19 and later): give the database name and the user's login too, for its JSON-RPC API.");
  const rpc = new OdooClient({ url: f.url, db: f.db, key: f.key, transport: { kind: "jsonrpc", uid: 0 }, fetch: fetchImpl });
  let uid: unknown;
  try {
    uid = await rpc.rpc("common", "authenticate", [f.db, f.login, f.key, {}]);
  } catch (e) {
    if (e instanceof OdooError && e.code === "missing") throw bad("No Odoo API answers at this address.");
    if (e instanceof OdooError || (e instanceof AdapterError && e.code === "unauthorized")) throw bad("Odoo refused this database, login or API key.");
    throw e;
  }
  if (!Number.isInteger(uid) || (uid as number) <= 0) throw bad("Odoo refused this database, login or API key.");
  const transport: Transport = { kind: "jsonrpc", uid: uid as number };
  rpc.transport = transport;
  const [me] = await rpc.call<{ tz?: unknown }[]>("res.users", "read", { ids: [uid as number], fields: ["tz"] });
  return { transport, uid: uid as number, tz: str(me?.tz) };
}

/** The fields of POST /v1/connect, checked with Odoo, and the company they open. */
export async function connectOdoo(f: Fields, fetchImpl: FetchLike): Promise<Omit<Connection, "id">> {
  const { transport, uid, tz } = await openTransport(f, fetchImpl);
  const c = new OdooClient({ url: f.url, db: f.db, key: f.key, transport, fetch: fetchImpl });
  try {
    const [user] = await c.call<{ company_id?: unknown }[]>("res.users", "read", { ids: [uid], fields: ["company_id"] });
    const companyId = m2oId(user?.company_id);
    if (companyId === null) throw bad("Odoo did not say which company this user works in.");
    const [co] = await c.call<Record<string, unknown>[]>("res.company", "read", { ids: [companyId], fields: ["name", "currency_id", "street", "street2", "city", "zip", "country_id", "phone", "website"] });
    const currencyId = m2oId(co?.currency_id);
    const [cur] = currencyId === null ? [] : await c.call<{ name?: unknown; decimal_places?: unknown }[]>("res.currency", "read", { ids: [currencyId], fields: ["name", "decimal_places"] });
    const currency = str(cur?.name);
    // Odoo's own decimals for the currency must be the contract's: else no amount could be passed on exactly.
    if (!priceable(currency) || cur?.decimal_places !== minorDigits(currency)) throw bad(`The company's currency (${currency || "none"}) cannot be priced exactly here.`);
    const countryId = m2oId(co?.country_id);
    const [country] = countryId === null ? [] : await c.call<{ code?: unknown }[]>("res.country", "read", { ids: [countryId], fields: ["code"] });
    const code = str(country?.code).toUpperCase();
    const address: Address = Object.fromEntries(
      Object.entries({ line1: clean(co?.street), line2: clean(co?.street2), city: clean(co?.city), postal_code: clean(co?.zip, 20), country: /^[A-Z]{2}$/.test(code) ? code : "", phone: clean(co?.phone, 40) }).filter(([, v]) => v),
    );
    const site = str(co?.website).trim();
    const website = /^https:\/\/[^\s]+$/.test(site) && site.length <= 200 ? site : undefined;
    return {
      url: f.url,
      ...(f.db ? { db: f.db } : {}),
      key: f.key,
      transport,
      companyId,
      name: clean(co?.name, 80) || new URL(f.url).hostname,
      currency,
      timeZone: tz && validZone(tz) ? tz : "UTC",
      address,
      ...(website ? { website } : {}),
      ...(f.hours ? { hours: f.hours } : {}),
      leadMinutes: f.leadMinutes,
    };
  } catch (e) {
    if (e instanceof OdooError) throw bad(e.code === "access" ? "This Odoo user may not read the company, products or sales orders; give the user Sales access." : `Odoo refused the connection (${e.message}).`);
    throw e;
  }
}
