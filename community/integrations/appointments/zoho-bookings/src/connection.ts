/**
 * Connecting a Zoho Bookings account (`connect.kind: "fields"`, stay/1 §10). The business makes a Self Client in the
 * Zoho API console of its own data centre and gives its client id and secret with either a grant code (made there
 * with scope `zohobookings.data.CREATE`, valid a few minutes: the adapter exchanges it) or a refresh token it
 * exchanged itself. The refresh token, the client and the data centre are sealed into the connection token; nothing
 * is stored but the hour-long access token (src/app.ts). Why not "Continue with Zoho": README, Connecting.
 */
import { bad, validZone, type FetchLike } from "../../../kit/src/index.ts";
import { DATA_CENTRES, isDataCentre, token, type DataCentre } from "./zoho.ts";

export type Connection = {
  /** The data centre's code (zoho.ts DATA_CENTRES): where every call of this connection goes. */
  dc: DataCentre;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The Zoho Bookings workspace this connection books in. */
  workspaceId: string;
  name: string;
  /** The IANA time zone Zoho gives the workspace's times in. */
  timeZone: string;
  /** Only these services are offered, when the business chose some (ids). */
  only?: string[];
};

/** What the Self Client's redirect is, on the Bookings "Generate access token" page. */
const SELF_CLIENT_REDIRECT = "https://deluge.zoho.com/delugeauth/callback";
const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const printable = (v: string, max: number) => v.length > 0 && v.length <= max && /^[\x21-\x7e]+$/.test(v);

export type Fields = { dc: DataCentre; clientId: string; clientSecret: string; refreshToken?: string; code?: string; workspace?: string; timeZone?: string; services: string[] };

/** The fields of POST /v1/connect, checked: nothing is sent anywhere before they are. */
export function readFields(body: Record<string, unknown>): Fields {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const dc = text(f, "data_centre").toLowerCase();
  if (!isDataCentre(dc)) throw bad(`data_centre must be one of ${Object.keys(DATA_CENTRES).join(", ")}.`);
  const clientId = text(f, "client_id");
  const clientSecret = text(f, "client_secret");
  if (!printable(clientId, 200) || !printable(clientSecret, 200)) throw bad("client_id and client_secret of your Zoho Self Client are required.");
  const refreshToken = text(f, "refresh_token");
  const code = text(f, "grant_code");
  if (!refreshToken === !code) throw bad("Give either a grant code (grant_code) or a refresh token (refresh_token), one of the two.");
  if ((refreshToken && !printable(refreshToken, 300)) || (code && !printable(code, 300))) throw bad("The grant code or refresh token is not one Zoho makes.");
  const workspace = text(f, "workspace");
  if (workspace && !/^[A-Za-z0-9._:-]{1,64}$/.test(workspace)) throw bad("workspace must be a Zoho Bookings workspace id.");
  const timeZone = text(f, "time_zone");
  if (timeZone && !validZone(timeZone)) throw bad("time_zone must be a time zone such as Asia/Riyadh.");
  const services = text(f, "services").split(/[\s,]+/).filter(Boolean);
  if (services.length > 100 || services.some((s) => !/^[A-Za-z0-9._:-]{1,64}$/.test(s))) throw bad("services must be Zoho Bookings service ids, separated by commas.");
  return { dc, clientId, clientSecret, ...(refreshToken ? { refreshToken } : {}), ...(code ? { code } : {}), ...(workspace ? { workspace } : {}), ...(timeZone ? { timeZone } : {}), services };
}

/** The refresh token: given, or from exchanging the grant code at the data centre's accounts server. */
export async function refreshTokenOf(f: Fields, fetchImpl: FetchLike): Promise<{ refreshToken: string; access?: { token: string; expiresIn: number } }> {
  if (f.refreshToken) return { refreshToken: f.refreshToken };
  let t;
  try {
    t = await token(fetchImpl, f.dc, { grant_type: "authorization_code", client_id: f.clientId, client_secret: f.clientSecret, redirect_uri: SELF_CLIENT_REDIRECT, code: f.code! });
  } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code === "unauthorized") throw bad("Zoho did not accept this grant code with this client (it lasts a few minutes, is used once, and belongs to one data centre).");
    throw e;
  }
  if (!t.refresh_token || !printable(t.refresh_token, 300)) throw bad("Zoho gave no refresh token for this grant code: make a new one with the access type offline.");
  return { refreshToken: t.refresh_token, access: { token: t.access_token, expiresIn: t.expires_in } };
}
