/**
 * Connecting a Calendly account (`connect.kind: "fields"`, stay/1 §10): the business's own personal access token,
 * checked with GET /users/me, then sealed with the few settings into the connection token. Nothing is kept here: the
 * token is the connection. Calendly's OAuth ("Continue with Calendly") needs an OAuth app registered with Calendly
 * and a token that renews; the kit's `redirect` connect is the path to it (README: Connecting).
 */
import { AdapterError, bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { CalendlyClient, CalendlyError, type CalUser } from "./calendly.ts";

export type Connection = {
  /** The account's personal access token. */
  key: string;
  /** The user's URI, as Calendly names it (`https://api.calendly.com/users/<uuid>`). */
  user: string;
  name: string;
  /** The business's IANA time zone: the user's, unless the connection names another. */
  timeZone: string;
  /** The user's own scheduling page. */
  page?: string;
  /** Only these event types are offered, when the business chose some (uuids). */
  only?: string[];
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** A personal access token is a signed token (JWT): three base64url parts. Its length is not documented. */
export const KEY = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

/** The fields of POST /v1/connect, checked, and the account they open. Event types named by slug become uuids in the caller. */
export async function connectAccount(body: Record<string, unknown>, api: string, fetchImpl: FetchLike): Promise<{ conn: Omit<Connection, "only">; me: CalUser; wanted: string[] }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const key = text(f, "access_token");
  if (key.length > 1400 || !KEY.test(key)) throw bad("A Calendly personal access token is required (Integrations & apps > API and webhooks in Calendly).");
  const zone = text(f, "time_zone");
  if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as Europe/Brussels.");
  const wanted = text(f, "event_types").split(/[\s,]+/).filter(Boolean);
  if (wanted.length > 50 || wanted.some((w) => !/^[A-Za-z0-9_-]{1,100}$/.test(w))) throw bad("event_types must be event type slugs or uuids, separated by commas.");
  let me: CalUser;
  try {
    me = await new CalendlyClient(api, key, fetchImpl).me();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Calendly refused this access token.");
    if (e instanceof CalendlyError) throw bad(`Calendly did not accept this access token (${e.status}).`);
    throw e;
  }
  // Calendly's own example writes "America/New York": a space for the underscore is read as the zone it means.
  const theirs = me.timezone.replace(/ /g, "_");
  const timeZone = zone || (validZone(theirs) ? theirs : "");
  if (!timeZone) throw bad("The Calendly user has no time zone this adapter knows: give time_zone.");
  const page = typeof me.scheduling_url === "string" && /^https:\/\//.test(me.scheduling_url) ? me.scheduling_url.slice(0, 300) : undefined;
  return { conn: { key, user: me.uri, name: (me.name || me.slug || "Calendly user").slice(0, 80), timeZone, ...(page ? { page } : {}) }, me, wanted };
}
