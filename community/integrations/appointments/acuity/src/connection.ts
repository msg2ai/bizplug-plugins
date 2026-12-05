/**
 * Connecting an Acuity Scheduling account (`connect.kind: "fields"`, stay/1 §10): the business's own user id and API
 * key (Acuity: Integrations > API), checked with GET /me, then sealed with the few settings into the connection token.
 * Nothing is kept here: the token is the connection. Acuity's OAuth2 (for apps that connect many accounts) needs a
 * client Acuity registers first (README: Connecting).
 */
import { AdapterError, bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { AcuityClient, AcuityError, type AcuityMe } from "./acuity.ts";

export type Connection = {
  /** The account's numeric user id: the Basic auth user name. */
  user: string;
  /** The account's API key: the Basic auth password. */
  key: string;
  name: string;
  /** The business's IANA time zone, as GET /me says. */
  timeZone: string;
  /** The account's currency (GET /me), when it gives one. */
  currency?: string;
  /** The account's public scheduling page (GET /me `schedulingPage`), https only. */
  page?: string;
  /** Only these appointment types are offered, when the business chose some (ids). */
  only?: number[];
  /** The business takes payment at the visit: a priced type is booked here rather than on its own page. */
  payAtVisit?: boolean;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

export const https = (v: unknown): string | null => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

/** The fields of POST /v1/connect, checked, and the account they open. */
export async function connectAccount(body: Record<string, unknown>, api: string, fetchImpl: FetchLike): Promise<{ conn: Connection; me: AcuityMe }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const user = text(f, "user_id");
  if (!/^\d{1,20}$/.test(user)) throw bad("user_id is required: the number Acuity shows under Integrations > API.");
  const key = text(f, "api_key");
  // Printable characters only: the key goes into a request header.
  if (!key || key.length > 200 || /[^\x21-\x7e]/.test(key)) throw bad("api_key is required: the API key Acuity shows under Integrations > API.");
  const wanted = text(f, "appointment_types").split(/[\s,]+/).filter(Boolean);
  if (wanted.length > 100 || wanted.some((w) => !/^\d{1,20}$/.test(w))) throw bad("appointment_types must be appointment type ids, separated by commas.");
  const paid = text(f, "paid_types") || "page";
  if (paid !== "page" && paid !== "visit") throw bad("paid_types must be page or visit.");
  let me: AcuityMe;
  try {
    me = await new AcuityClient(api, user, key, fetchImpl).me();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Acuity Scheduling refused this user id and API key.");
    if (e instanceof AcuityError) throw bad(`Acuity Scheduling did not accept this user id and API key (${e.status}).`);
    throw e;
  }
  if (!validZone(me.timezone)) throw bad("The Acuity Scheduling account has no time zone this adapter knows.");
  const currency = typeof me.currency === "string" && /^[A-Za-z]{3}$/.test(me.currency) ? me.currency.toUpperCase() : undefined;
  const page = https(me.schedulingPage);
  return {
    me,
    conn: {
      user,
      key,
      name: (me.name || me.email || `Acuity user ${me.id}`).slice(0, 80),
      timeZone: me.timezone,
      ...(currency ? { currency } : {}),
      ...(page ? { page } : {}),
      ...(wanted.length ? { only: wanted.map(Number) } : {}),
      ...(paid === "visit" ? { payAtVisit: true } : {}),
    },
  };
}
