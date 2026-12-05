/**
 * Lightspeed Restaurant K-Series: the OAuth token endpoint and the few API calls this adapter makes, with the field
 * names of the official reference (https://api-docs.lsk.lightspeed.app, its OpenAPI file source.json, and the
 * Authorization guide of https://api-portal.lsk.lightspeed.app). Nothing else in the adapter knows Lightspeed's words.
 *
 *   POST {auth}/token                                   grant_type=authorization_code | refresh_token, HTTP Basic
 *   GET  /o/op/data/businesses                          [ { id, name, businessLocations: [ { id, name } ] } ]
 *   GET  /f/data/businesses                             { _embedded: { businessList: [ { businessId, businessName,
 *                                                       currencyCode, businessLocations: [ { blID, blName, country, timezone } ] } ] } }
 *   GET  /o/op/data/account-profiles?businessLocationId { businessLocationId, accountProfileList: [ { id, code, name, deliveryMode } ] }
 *   GET  /o/op/1/menu/list?businessLocationId=          [ { menuName, ikentooMenuId } ]
 *   GET  /o/op/2/menu/load/{menuId}?businessLocationId=&accountProfile=&richContent=true
 *                                                       { menuName, menuEntryGroups: [ group { menuEntry: [...] } ] }
 *   GET  /o/op/1/itemAvailability?businessLocationId=&skus=&page=&size=   { data: [ { sku, count } ], metadata }
 *   GET  /o/op/1/onlineOrderReadiness?businessLocationId= { status: READY | NOT_READY, posStatus, ... }
 *   PUT  /o/wh/1/webhook                                create a webhook endpoint (endpointId, url, basic auth)
 *   DELETE /o/wh/1/webhook/{endpointId}
 *   POST /o/op/1/order/toGo                             200 { status: "ok" }; 409 the thirdPartyReference was used
 *
 * The access token lives 25 minutes and a refresh token is single use (Authorization guide): see tokens.ts.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";
import type { OAuthClient } from "./config.ts";

/** BizPlug waits 8 seconds for a read and 20 for an order: a token renewal and two calls fit in a read. */
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 12_000;

/** Lightspeed said no (a 4xx other than 401): it did nothing. The caller says what a 400, 404 or 409 means. */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly body: unknown;
  constructor(answered: number, body: unknown) {
    super("upstream_unavailable", `Lightspeed refused the request (${answered}).`);
    this.answered = answered;
    this.body = body;
  }
}

const record = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === "object" && !Array.isArray(v); // eslint-disable-line @typescript-eslint/no-explicit-any
const broken = (what: string) => new AdapterError("upstream_unavailable", `Lightspeed's ${what} was not in the documented form.`);
async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export type Issued = { access: string; refresh: string; expiresIn: number; refreshExpiresIn: number };

/** The token endpoint: a code from the sign-in, or the refresh token, for a new pair. HTTP Basic with the client. */
export async function requestTokens(fetchImpl: FetchLike, oauth: OAuthClient, grant: { code: string; redirectUri: string } | { refreshToken: string }): Promise<Issued> {
  const form = new URLSearchParams("code" in grant ? { grant_type: "authorization_code", code: grant.code, redirect_uri: grant.redirectUri } : { grant_type: "refresh_token", refresh_token: grant.refreshToken });
  let res: Response;
  try {
    res = await fetchImpl(oauth.tokenUrl, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Lightspeed's sign-in did not answer in time.");
  }
  const json = await bodyOf(res);
  // 400 invalid_grant: a code or refresh token that is used, expired or revoked. 401: the client itself.
  if (res.status === 400 || res.status === 401) throw new Refused(res.status, json);
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Lightspeed's sign-in answered ${res.status}.`);
  if (!record(json) || typeof json.access_token !== "string" || !json.access_token || typeof json.refresh_token !== "string" || !json.refresh_token) throw broken("token answer");
  const n = (v: unknown, d: number) => (Number.isFinite(v) && (v as number) > 0 ? (v as number) : d);
  return { access: json.access_token, refresh: json.refresh_token, expiresIn: n(json.expires_in, 1500), refreshExpiresIn: n(json.refresh_expires_in, 40 * 86_400) };
}

export type Location = { id: number; name: string; businessName: string; currency?: string; timeZone?: string; country?: string };
export type Profile = { id?: number; code: string; name: string; deliveryMode?: string };
export type MenuRef = { id: number; name: string };
export type Readiness = { status: string; acceptingOnlineOrders?: boolean; salesPeriod?: string };

/** One line of a To Go order (apeToGoOrderItemLine). */
export type OrderLine = { sku: string; quantity: number; modifiers?: { modifierId: string }[]; subItems?: { sku: string; quantity: number }[] };
export type ToGoOrder = {
  businessLocationId: number;
  thirdPartyReference: string;
  endpointId: string;
  customerInfo: { firstName: string; lastName?: string; email?: string; contactNumberAsE164?: string };
  orderNote?: string;
  accountProfileCode: string;
  orderCollectionTimeAsIso8601: string;
  maxTimeToAttemptOrderDeliverToPos: number;
  items: OrderLine[];
};

/** The calls, with an access token `access` gives (renewed when it must be); a 401 renews it once and tries again. */
export class LskClient {
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly access: (force: boolean) => Promise<string>;
  constructor(deps: { api: string; fetch: FetchLike }, access: (force: boolean) => Promise<string>) {
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.access = access;
  }

  private async call(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: unknown, retried = false): Promise<unknown> {
    const token = await this.access(retried);
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Lightspeed did not answer in time.");
    }
    if (res.status === 401) {
      if (!retried) return this.call(method, path, body, true);
      throw new AdapterError("unauthorized", "Lightspeed refused this connection's access; connect the restaurant again.");
    }
    if (res.status === 403) throw new AdapterError("unauthorized", "Lightspeed refused this access (403): the connection lacks a scope or the location; connect the restaurant again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Lightspeed's rate limit was reached; try again shortly.", 30);
    const json = await bodyOf(res);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status, json);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Lightspeed answered ${res.status}.`);
    return json;
  }

  /** Every business location the token reaches, with its currency, time zone and country where the financial API gives them. */
  async locations(): Promise<Location[]> {
    const [op, fin] = await Promise.all([this.call("GET", "/o/op/data/businesses"), this.call("GET", "/f/data/businesses")]);
    if (!Array.isArray(op)) throw broken("list of businesses");
    const list = record(fin) && record(fin._embedded) && Array.isArray(fin._embedded.businessList) ? fin._embedded.businessList : [];
    const extra = new Map<number, { currency?: string; timeZone?: string; country?: string }>();
    for (const b of list.filter(record))
      for (const l of (Array.isArray(b.businessLocations) ? b.businessLocations : []).filter(record))
        if (Number.isSafeInteger(l.blID)) extra.set(l.blID, { ...(typeof b.currencyCode === "string" ? { currency: b.currencyCode } : {}), ...(typeof l.timezone === "string" ? { timeZone: l.timezone } : {}), ...(typeof l.country === "string" ? { country: l.country } : {}) });
    return op.filter(record).flatMap((b) =>
      (Array.isArray(b.businessLocations) ? b.businessLocations : [])
        .filter((l: unknown) => record(l) && Number.isSafeInteger(l.id))
        .map((l: Record<string, unknown>) => ({ id: l.id as number, name: typeof l.name === "string" ? l.name : `Location ${l.id}`, businessName: typeof b.name === "string" ? b.name : "", ...extra.get(l.id as number) })),
    );
  }

  async profiles(bl: number): Promise<Profile[]> {
    const r = await this.call("GET", `/o/op/data/account-profiles?businessLocationId=${bl}`);
    if (!record(r) || !Array.isArray(r.accountProfileList)) throw broken("order profiles");
    return r.accountProfileList.filter((p: unknown): p is Profile => record(p) && typeof p.code === "string" && p.code.length > 0).map((p: Profile) => ({ ...(Number.isSafeInteger(p.id) ? { id: p.id } : {}), code: p.code, name: typeof p.name === "string" ? p.name : p.code, ...(typeof p.deliveryMode === "string" ? { deliveryMode: p.deliveryMode } : {}) }));
  }

  async menus(bl: number): Promise<MenuRef[]> {
    const r = await this.call("GET", `/o/op/1/menu/list?businessLocationId=${bl}`);
    if (!Array.isArray(r)) throw broken("list of menus");
    return r.filter((m) => record(m) && Number.isSafeInteger(m.ikentooMenuId)).map((m) => ({ id: m.ikentooMenuId, name: typeof m.menuName === "string" ? m.menuName : `Menu ${m.ikentooMenuId}` }));
  }

  /** A menu (V2: with product modifier groups), priced for the order profile, with rich content (photos, texts, allergens). */
  async menu(bl: number, menuId: number, profile: string): Promise<Record<string, unknown>> {
    const q = new URLSearchParams({ businessLocationId: String(bl), accountProfile: profile, richContent: "true" });
    const r = await this.call("GET", `/o/op/2/menu/load/${menuId}?${q}`);
    if (!record(r) || !Array.isArray(r.menuEntryGroups)) throw broken("menu");
    return r;
  }

  /** The items with a sales restriction (a count left), all of them or those of `skus`. Items not listed are not restricted. */
  async restricted(bl: number, skus?: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ businessLocationId: String(bl), page: String(page), size: "100" });
      for (const s of skus ?? []) q.append("skus", s);
      const r = await this.call("GET", `/o/op/1/itemAvailability?${q}`);
      if (!record(r) || !Array.isArray(r.data)) throw broken("item availability");
      for (const x of r.data.filter(record)) if (typeof x.sku === "string" && Number.isInteger(x.count)) out.set(x.sku, Math.max(0, x.count));
      const pages = record(r.metadata) && Number.isInteger(r.metadata.totalPages) ? r.metadata.totalPages : 1;
      if (page + 1 >= pages) break;
    }
    return out;
  }

  async readiness(bl: number): Promise<Readiness> {
    const r = await this.call("GET", `/o/op/1/onlineOrderReadiness?businessLocationId=${bl}`);
    if (!record(r) || typeof r.status !== "string") throw broken("online ordering readiness");
    const pos = record(r.posStatus) ? r.posStatus : {};
    return { status: r.status, ...(typeof pos.acceptingOnlineOrders === "boolean" ? { acceptingOnlineOrders: pos.acceptingOnlineOrders } : {}), ...(typeof pos.salesPeriod === "string" ? { salesPeriod: pos.salesPeriod } : {}) };
  }

  /** The webhook endpoint an order names (`endpointId`): where Lightspeed sends what became of the order. */
  createWebhook(w: { endpointId: string; url: string; username: string; password: string }) {
    return this.call("PUT", "/o/wh/1/webhook", { endpointId: w.endpointId, url: w.url, withBasicAuth: true, username: w.username, password: w.password, subscribeTo: [{ resource: "order", name: "DELIVERED" }] });
  }
  deleteWebhook(endpointId: string) {
    return this.call("DELETE", `/o/wh/1/webhook/${encodeURIComponent(endpointId)}`);
  }

  /** Refused(409): this thirdPartyReference was used already, so the order was made before. */
  async toGo(order: ToGoOrder): Promise<void> {
    await this.call("POST", "/o/op/1/order/toGo", order);
  }
}
