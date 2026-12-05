/**
 * Connecting a Mindbody site (`connect.kind: "fields"`, stay/1 §10): the site id, a staff member's username and
 * password (Mindbody books appointments only with a staff user token), and optionally the location and the session
 * types to offer. The login is checked by issuing a token, the site and its locations are read, and everything is
 * sealed into the connection token. Nothing is kept here.
 */
import { AdapterError, bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { MindbodyClient, MindbodyError, TokenCache, type MbLocation, type MbSite } from "./mindbody.ts";

export type Connection = {
  siteId: string;
  username: string;
  password: string;
  locationId: number;
  /** The site's name, for labels. */
  name: string;
  /** The site's IANA time zone: Mindbody's times are the site's local times. */
  timeZone: string;
  /** Appointments are added as requests the business reviews (`IsRequest`), when the business chose so. */
  requests: boolean;
  /** Only these session types are offered, when the business chose some. */
  only?: number[];
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/**
 * Mindbody's Site.TimeZone is documented only as "the time zone the site is located in". An IANA name is used as it
 * is; the Windows names Mindbody's .NET platform is known to use for its main markets are turned into IANA ones (to
 * verify); anything else needs the `time_zone` field.
 */
const WINDOWS: Record<string, string> = {
  "Pacific Standard Time": "America/Los_Angeles",
  "Mountain Standard Time": "America/Denver",
  "US Mountain Standard Time": "America/Phoenix",
  "Central Standard Time": "America/Chicago",
  "Eastern Standard Time": "America/New_York",
  "Alaskan Standard Time": "America/Anchorage",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Atlantic Standard Time": "America/Halifax",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Romance Standard Time": "Europe/Paris",
  "Central Europe Standard Time": "Europe/Budapest",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "E. Australia Standard Time": "Australia/Brisbane",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "W. Australia Standard Time": "Australia/Perth",
  "New Zealand Standard Time": "Pacific/Auckland",
  "Arabian Standard Time": "Asia/Dubai",
  "Arab Standard Time": "Asia/Riyadh",
  "India Standard Time": "Asia/Kolkata",
  "Singapore Standard Time": "Asia/Singapore",
};
export const zoneOf = (s: MbSite | null): string => {
  const z = typeof s?.TimeZone === "string" ? s.TimeZone.trim() : "";
  if (validZone(z)) return z;
  return WINDOWS[z] ?? "";
};

export async function connectSite(body: Record<string, unknown>, o: { api: string; apiKey: string; fetch: FetchLike; tokens: TokenCache; now: () => number }): Promise<{ conn: Connection; client: MindbodyClient; location: MbLocation; wanted: number[] }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const siteId = text(f, "site_id");
  if (!/^-?\d{1,10}$/.test(siteId)) throw bad("site_id must be your Mindbody site id, a number (-99 is Mindbody's sandbox).");
  const username = text(f, "username");
  const password = typeof f.password === "string" ? f.password : "";
  if (!username || username.length > 200 || /[\u0000-\u001f]/.test(username)) throw bad("username is required: a Mindbody staff login of this site.");
  if (!password || password.length > 200) throw bad("password is required: the password of that staff login.");
  const zone = text(f, "time_zone");
  if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as America/New_York.");
  const loc = text(f, "location_id");
  if (loc && !/^\d{1,10}$/.test(loc)) throw bad("location_id must be a Mindbody location id, a number.");
  const wanted = text(f, "session_types").split(/[\s,]+/).filter(Boolean);
  if (wanted.length > 100 || wanted.some((w) => !/^\d{1,10}$/.test(w))) throw bad("session_types must be session type ids, separated by commas.");
  const confirm = text(f, "confirmation").toLowerCase();
  if (confirm && confirm !== "instant" && confirm !== "request") throw bad("confirmation must be instant or request.");

  const client = new MindbodyClient({ api: o.api, apiKey: o.apiKey, siteId, login: { username, password }, fetch: o.fetch, tokens: o.tokens, now: o.now });
  let site: MbSite | null;
  let locations: MbLocation[];
  try {
    await client.issueToken();
    [site, locations] = await Promise.all([client.site(), client.locations()]);
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Mindbody refused this staff login, or this site has not activated this integration (README: Connecting).");
    if (e instanceof MindbodyError) throw bad(`Mindbody did not accept this site or login (${e.status} ${e.code}).`);
    throw e;
  }
  let location: MbLocation | undefined;
  if (loc) location = locations.find((l) => String(l.Id) === loc);
  else if (locations.length === 1) location = locations[0];
  else if (!locations.length) throw bad("This Mindbody site has no location.");
  else throw bad(`This site has ${locations.length} locations: give location_id (${locations.slice(0, 10).map((l) => `${l.Id} ${l.Name ?? ""}`.trim()).join(", ")}).`);
  if (!location) throw bad("location_id is not a location of this Mindbody site.");
  const timeZone = zone || zoneOf(site);
  if (!timeZone) throw bad("Mindbody did not give this site's time zone in a form this adapter knows: give time_zone.");
  const name = (site?.Name || location.Name || `Mindbody site ${siteId}`).slice(0, 80);
  return { conn: { siteId, username, password, locationId: location.Id, name, timeZone, requests: confirm === "request" }, client, location, wanted: wanted.map(Number) };
}
