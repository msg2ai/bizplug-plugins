/**
 * Connecting a Zenoti center (`connect.kind: "fields"`, stay/1 §10): the organization's API key, checked by listing its
 * centers (GET /v1/centers), and the one center BizPlug books in (appt/1: one location per connection). Nothing is kept
 * here: the key, the center and its time zone are sealed into the connection token.
 */
import { AdapterError, bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { isGuid, zoneOf } from "./services.ts";
import { ZenotiClient, ZenotiError, type ZCenter } from "./zenoti.ts";

export type Connection = {
  /** The organization's Zenoti API key. */
  key: string;
  /** The center's id (a GUID). */
  centerId: string;
  name: string;
  /** The center's IANA time zone: Zenoti's Windows zone read as IANA, unless the business gave one. */
  timeZone: string;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** Zenoti's keys are long hexadecimal strings ("Authentication": 64 characters in its example); anything printable is let through to Zenoti. */
export const KEY = /^[A-Za-z0-9._~+/=-]{16,512}$/;

/** The fields of POST /v1/connect, checked, and the center they open. */
export async function connectCenter(body: Record<string, unknown>, api: string, fetchImpl: FetchLike): Promise<{ conn: Omit<Connection, never>; center: ZCenter }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const key = text(f, "api_key");
  if (!KEY.test(key)) throw bad("A Zenoti API key is required (Configuration > Integrations > Apps in Zenoti, at organization level).");
  const wanted = text(f, "center");
  if (wanted && !/^[A-Za-z0-9 ._-]{1,64}$/.test(wanted)) throw bad("center must be the center's id or code as Zenoti shows it.");
  const zone = text(f, "time_zone");
  if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as America/New_York.");
  let centers: ZCenter[];
  try {
    centers = await new ZenotiClient(api, key, fetchImpl).centers();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Zenoti refused this API key.");
    if (e instanceof ZenotiError) throw bad(`Zenoti did not accept this API key (${e.status}).`);
    throw e;
  }
  if (!centers.length) throw bad("This Zenoti API key sees no center.");
  let center: ZCenter | undefined;
  if (wanted) center = centers.find((c) => (isGuid(wanted) && c.id.toLowerCase() === wanted.toLowerCase()) || (c.code && c.code.toLowerCase() === wanted.toLowerCase()));
  else if (centers.length === 1) center = centers[0];
  else throw bad(`This organization has ${centers.length} centers: give center, the id or code of the one to book in.`);
  if (!center) throw bad("center names no center this API key sees.");
  if (!isGuid(center.id)) throw new AdapterError("upstream_unavailable", "Zenoti's center id was not in the documented form.");
  const timeZone = zone || zoneOf(center);
  if (!timeZone) throw bad(`This adapter cannot read Zenoti's time zone "${String(center.location?.time_zone?.standard_name ?? "")}" for the center: give time_zone.`);
  return { conn: { key, centerId: center.id.toLowerCase(), name: (center.display_name || center.name || center.code || "Zenoti center").trim().slice(0, 80), timeZone }, center };
}
