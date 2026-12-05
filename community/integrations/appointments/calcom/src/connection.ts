/**
 * Connecting a Cal.com account (`connect.kind: "fields"`, stay/1 §10): the business's own API key, checked with
 * GET /v2/me, then sealed with the few settings into the connection token. Nothing is kept here: the token is the
 * connection. A per-account API key is what Cal.com offers any account at once; its OAuth ("Continue with Cal.com")
 * needs a client Cal.com approves first (README: Connecting).
 */
import { AdapterError, bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { CalcomClient, CalcomError, type CalMe } from "./calcom.ts";

export type Connection = {
  /** The account's Cal.com API key. */
  key: string;
  userId: number;
  name: string;
  /** The business's IANA time zone: the profile's, unless the connection names another. */
  timeZone: string;
  /** Only these event types are offered, when the business chose some (ids). */
  only?: number[];
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** `cal_live_...` for a live key, `cal_...` for a test-mode one (API v2 introduction). */
export const KEY = /^cal_[A-Za-z0-9_]{8,200}$/;

/** The fields of POST /v1/connect, checked, and the account they open. Event types named by slug are turned into ids by the caller. */
export async function connectAccount(body: Record<string, unknown>, api: string, fetchImpl: FetchLike): Promise<{ conn: Omit<Connection, "only">; me: CalMe; wanted: string[] }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const key = text(f, "api_key");
  if (!KEY.test(key)) throw bad("A Cal.com API key is required: it starts with cal_live_ (Settings > Security in Cal.com).");
  const zone = text(f, "time_zone");
  if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as Europe/Brussels.");
  const wanted = text(f, "event_types").split(/[\s,]+/).filter(Boolean);
  if (wanted.length > 50 || wanted.some((w) => !/^[A-Za-z0-9_-]{1,100}$/.test(w))) throw bad("event_types must be event type ids or slugs, separated by commas.");
  let me: CalMe;
  try {
    me = await new CalcomClient(api, key, fetchImpl).me();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Cal.com refused this API key.");
    if (e instanceof CalcomError) throw bad(`Cal.com did not accept this API key (${e.status}).`);
    throw e;
  }
  const timeZone = zone || (validZone(me.timeZone) ? me.timeZone : "");
  if (!timeZone) throw bad("The Cal.com profile has no time zone this adapter knows: give time_zone.");
  return { conn: { key, userId: me.id, name: (me.name || me.username || `Cal.com user ${me.id}`).slice(0, 80), timeZone }, me, wanted };
}
