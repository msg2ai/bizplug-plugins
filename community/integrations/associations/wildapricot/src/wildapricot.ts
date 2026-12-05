/**
 * Wild Apricot Admin API client (WildApricot's own OpenAPI, "Wild Apricot Admin API" 9.14.0-oas3 on SwaggerHub:
 * https://app.swaggerhub.com/apis-docs/WildApricot/wild-apricot_public_api/9.14.0-oas3), one per connection.
 *
 * Access: an organization's admin makes an API key (an authorized application). It is exchanged for a short-lived
 * bearer token at https://oauth.wildapricot.org/auth/token with the client-credentials flow, client id "APIKEY" and
 * the key as secret, scope "auto" (the OpenAPI's OAuth2_clientCredentials scheme). The token is kept until shortly
 * before its `expires_in`, sealed in the store (kit.secrets), so instances share it, and asked for again on a 401.
 */
import { AdapterError, type FetchLike, type Kit } from "../../../kit/src/index.ts";

/** An answer Wild Apricot refused (4xx other than 401/403/429) that the contract has no word for; the caller decides. */
export class WaError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`Wild Apricot answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** BizPlug waits 8 seconds for a read: two calls and a token fit. */
const TIMEOUT_MS = 3_000;
/** A token is used until this long before Wild Apricot says it ends. */
const TOKEN_MARGIN_MS = 60_000;
const RECONNECT = "Wild Apricot refused the API key; ask the organization's admin for a new one and connect again.";
/** Wild Apricot's 429: "Wait for a minute and try again." */
const RATE_LIMITED = () => new AdapterError("upstream_unavailable", "Wild Apricot's rate limit was reached; try again in a minute.", 60);

export type WaFieldValue = { FieldName?: string; SystemCode?: string; Value?: unknown; CustomAccessLevel?: string };
export type WaContact = {
  Id: number;
  FirstName?: string;
  LastName?: string;
  Organization?: string;
  Email?: string;
  DisplayName?: string;
  MembershipEnabled?: boolean;
  MembershipLevel?: { Id?: number; Name?: string } | null;
  Status?: string;
  FieldValues?: WaFieldValue[];
};
export type WaField = { Id?: number; FieldName: string; SystemCode?: string; Access?: string; AdminOnly?: boolean; MemberOnly?: boolean; IsEditable?: boolean; FieldType?: string };
export type WaLevel = { Id: number; Name?: string; Description?: string; PublicCanApply?: boolean; Type?: string; MembershipFee?: number; RenewalPeriod?: { Kind?: string } };
export type WaAccount = { Id: number; Name?: string; PrimaryDomainName?: string; TimeZone?: { ZoneId?: string; Name?: string; UtcOffset?: number }; Currency?: { Code?: string; Symbol?: string } };
export type WaGroup = { Id: number; Name?: string; ContactIds?: number[] };
export type WaEvent = { Id: number; Name?: string; StartDate?: string; EndDate?: string; Location?: string; RegistrationEnabled?: boolean; AccessLevel?: string; StartTimeSpecified?: boolean; EndTimeSpecified?: boolean };

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

/** Process-wide: the last token per API key name, so a busy connection does not read the store on every call. */
const memo = new Map<string, { token: string; until: number }>();
/** Token requests under way per API key name: calls that find theirs refused at the same moment share one new token. */
const inflight = new Map<string, Promise<string>>();

export class WaClient {
  private readonly kit: Kit<object>;
  private readonly api: string;
  private readonly oauth: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(kit: Kit<object>, api: string, oauth: string, apiKey: string) {
    this.kit = kit;
    this.api = api;
    this.oauth = oauth;
    this.apiKey = apiKey;
    this.fetchImpl = kit.fetch;
  }

  private get tokenKey() {
    return `watoken:${this.kit.secrets.name(this.oauth, this.apiKey)}`;
  }

  /** A bearer token for the key: remembered, or asked for. 401 (unauthorized) when Wild Apricot refuses the key. */
  async token(fresh = false): Promise<string> {
    const key = this.tokenKey;
    const now = this.kit.now();
    if (!fresh) {
      const hit = memo.get(key);
      if (hit && hit.until > now) return hit.token;
      const kept = await this.kit.secrets.get(key);
      const m = kept ? /^(\d+) (.+)$/.exec(kept) : null;
      if (m && Number(m[1]) > now) {
        memo.set(key, { token: m[2], until: Number(m[1]) });
        return m[2];
      }
    }
    const pending = inflight.get(key);
    if (pending) return pending;
    const asked = this.ask(key).finally(() => inflight.delete(key));
    inflight.set(key, asked);
    return asked;
  }

  private async ask(key: string): Promise<string> {
    const now = this.kit.now();
    let res: Response;
    try {
      res = await this.fetchImpl(this.oauth, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from(`APIKEY:${this.apiKey}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: "grant_type=client_credentials&scope=auto",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Wild Apricot did not answer in time.");
    }
    if (res.status === 429) throw RATE_LIMITED();
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Wild Apricot's token service answered ${res.status}.`);
    const t = (await bodyOf(res)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (!t || typeof t.access_token !== "string" || !t.access_token || /\s/.test(t.access_token)) throw new AdapterError("upstream_unavailable", "Wild Apricot's token answer was not in the documented form.");
    const life = typeof t.expires_in === "number" && t.expires_in > 0 ? t.expires_in * 1000 : 30 * 60_000;
    const until = now + Math.max(life - TOKEN_MARGIN_MS, 30_000);
    memo.delete(key);
    if (memo.size > 5_000) memo.delete(memo.keys().next().value!);
    memo.set(key, { token: t.access_token, until });
    await this.kit.secrets.set(key, `${until} ${t.access_token}`, until - now).catch(() => undefined);
    return t.access_token;
  }

  /** One API call under /v2.x. Throws WaError for a refusal the caller must judge, AdapterError for anything the contract can say. */
  async call<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, query: Record<string, string> = {}, body?: unknown, retried = false): Promise<T> {
    const qs = new URLSearchParams(query).toString();
    const token = await this.token(retried);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}${qs ? `?${qs}` : ""}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Wild Apricot did not answer in time.");
    }
    if (res.ok) return (await bodyOf(res)) as T;
    const err = await bodyOf(res);
    // A token that ended early (or was revoked): one new token, one more try; a refused key ends the connection.
    if (res.status === 401 && !retried) return this.call<T>(method, path, query, body, true);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw RATE_LIMITED();
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Wild Apricot answered ${res.status}.`);
    throw new WaError(res.status, err);
  }

  accounts = () => this.call<WaAccount[]>("GET", "/accounts");
  account = (id: number) => this.call<WaAccount>("GET", `/accounts/${id}`);
  contactFields = (id: number) => this.call<WaField[]>("GET", `/accounts/${id}/contactfields`);
  levels = (id: number) => this.call<WaLevel[]>("GET", `/accounts/${id}/membershiplevels`);
  groups = (id: number) => this.call<WaGroup[]>("GET", `/accounts/${id}/membergroups`);
  group = (id: number, groupId: number) => this.call<WaGroup>("GET", `/accounts/${id}/membergroups/${groupId}`);
  contact = (id: number, contactId: number) => this.call<WaContact>("GET", `/accounts/${id}/contacts/${contactId}`);
  createContact = (id: number, body: unknown) => this.call<WaContact>("POST", `/accounts/${id}/contacts`, {}, body);
  updateContact = (id: number, contactId: number, body: unknown) => this.call<WaContact>("PUT", `/accounts/${id}/contacts/${contactId}`, {}, body);
  rejectPending = (id: number, contactId: number) => this.call<unknown>("POST", `/rpc/${id}/RejectPendingMembership`, { contactId: String(contactId) });

  /**
   * Contacts, synchronously ($async=false: "the response is just an array of contacts"; the schema also shows
   * `{ Contacts: [...] }`, read too), 100 a page ($top's maximum), up to `maxPages`.
   */
  async contacts(id: number, query: Record<string, string>, maxPages = 1): Promise<WaContact[]> {
    const out: WaContact[] = [];
    for (let p = 0; p < maxPages; p++) {
      const r = await this.call<unknown>("GET", `/accounts/${id}/contacts`, { ...query, $async: "false", $top: "100", $skip: String(p * 100) });
      const rows = Array.isArray(r) ? r : r && typeof r === "object" && Array.isArray((r as { Contacts?: unknown }).Contacts) ? (r as { Contacts: WaContact[] }).Contacts : null;
      if (!rows) throw new AdapterError("upstream_unavailable", "Wild Apricot's contact list was not in the documented form.");
      out.push(...(rows as WaContact[]));
      if (rows.length < 100) break;
    }
    return out;
  }

  /** Upcoming events ($filter IsUpcoming eq true, by start date), one page of at most `top`. */
  async events(id: number, top: number): Promise<WaEvent[]> {
    const r = await this.call<unknown>("GET", `/accounts/${id}/events`, { $async: "false", $filter: "IsUpcoming eq true", $sort: "ByStartDate asc", $top: String(top) });
    const rows = Array.isArray(r) ? r : r && typeof r === "object" && Array.isArray((r as { Events?: unknown }).Events) ? (r as { Events: WaEvent[] }).Events : null;
    if (!rows) throw new AdapterError("upstream_unavailable", "Wild Apricot's event list was not in the documented form.");
    return rows as WaEvent[];
  }
}
