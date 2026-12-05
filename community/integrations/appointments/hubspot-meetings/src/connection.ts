/**
 * Connecting a HubSpot account (`connect.kind: "fields"`, stay/1 §10): the business's own access token (a service
 * key), checked with GET /account-info/2026-09/details, then sealed with the few settings into the connection token.
 * Nothing is kept here: the token is the connection. "Connect with HubSpot" (OAuth) needs a public app HubSpot lists
 * first (README: Connecting).
 */
import { AdapterError, bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { HubspotClient, HubspotError, type HsAccount } from "./hubspot.ts";

export type Connection = {
  /** The account's access token (a service key, or a legacy private app's token). */
  key: string;
  portalId: number;
  name: string;
  /** The business's IANA time zone: the account's, unless the connection names another. */
  timeZone: string;
  /** Only these scheduling pages are offered, when the business chose some (link ids). */
  only?: string[];
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** A bearer token as HubSpot issues them (service keys and private app tokens read `pat-na1-...`): no spaces, no controls. */
export const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{19,499}$/;

/** The fields of POST /v1/connect, checked, and the account they open. Pages named by slug are turned into ids by the caller. */
export async function connectAccount(body: Record<string, unknown>, api: string, fetchImpl: FetchLike): Promise<{ conn: Omit<Connection, "only">; account: HsAccount; wanted: string[] }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const key = text(f, "access_token");
  if (!TOKEN.test(key)) throw bad("A HubSpot access token is required: a service key (Development > Keys > Service keys in HubSpot), which starts with pat-.");
  const zone = text(f, "time_zone");
  if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as America/New_York.");
  const wanted = text(f, "meeting_links").split(/[\s,]+/).filter(Boolean);
  if (wanted.length > 50 || wanted.some((w) => !/^[A-Za-z0-9_/-]{1,100}$/.test(w))) throw bad("meeting_links must be scheduling page ids or slugs, separated by commas.");
  let account: HsAccount;
  try {
    account = await new HubspotClient(api, key, fetchImpl).account();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("HubSpot refused this access token.");
    if (e instanceof HubspotError) throw bad(`HubSpot did not accept this access token (${e.status}).`);
    throw e;
  }
  // HubSpot writes the account's zone as an IANA name; one it writes otherwise is not guessed at.
  const timeZone = zone || (validZone(account.timeZone) ? account.timeZone : "");
  if (!timeZone) throw bad("The HubSpot account's time zone is not one this adapter knows: give time_zone.");
  const name = (account.portalName || `HubSpot account ${account.portalId}`).slice(0, 80);
  return { conn: { key, portalId: account.portalId, name, timeZone }, account, wanted };
}
