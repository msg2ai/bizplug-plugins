/**
 * A stand-in for Lightspeed Restaurant K-Series, built from its official reference (https://api-docs.lsk.lightspeed.app,
 * source.json) and the Authorization guide: the token endpoint (HTTP Basic, form-encoded, access tokens of 25 minutes,
 * single-use refresh tokens), the Order and Pay calls this adapter makes, with their documented field names, and the
 * order notifications it posts to a webhook endpoint. It refuses what the reference marks required (a To Go order's
 * businessLocationId, thirdPartyReference, endpointId, customerInfo.firstName; a line's sku and quantity) and answers
 * 409 to a thirdPartyReference used before. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Handler, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

/** A Monday, 13:00 in Amsterdam. */
export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://adapters.example/lightspeed-restaurant";
export const API = "https://api.lsk.lightspeed.app";
export const AUTH = "https://auth.lsk-prod.app/realms/k-series/protocol/openid-connect";
export const CLIENT = { id: "bizplug-client", secret: "client-secret-for-tests" };
export const RETURN = "https://www.bizplug.ai/portal/integrations/return";
export const CODE = "lsk-authorization-code";
export const BL = 45454565682155;
export const MENU = 141948669132851;
export const CUSTOMER = { name: "Ana de Vries", email: "ana@example.com", phone: "+31 6 1234 5678" };
export const OAUTH_ENV: Env = { LIGHTSPEED_RESTAURANT_CLIENT_ID: CLIENT.id, LIGHTSPEED_RESTAURANT_CLIENT_SECRET: CLIENT.secret };
const IMG = "https://rich-content.lsk.example/img";

/** The Online menu as GET /o/op/2/menu/load/{menuId} answers it. */
export function menuFixture(): any { // eslint-disable-line @typescript-eslint/no-explicit-any
  const item = (productName: string, sku: string | undefined, productPrice: unknown, more: Record<string, unknown> = {}) => ({ "@type": "menuItem", productName, ...(sku ? { sku } : {}), productPrice, taxIncludedInPrice: true, defaultTaxPercentage: 9, asSubItem: false, ...more });
  return {
    menuName: "Online",
    ikentooMenuId: MENU,
    richDataMissing: false,
    menuEntryGroups: [
      {
        "@type": "group", id: "141948669133028", name: "Burgers", color: "blue",
        menuEntry: [
          item("Burger", "BRG-1", 12.5, {
            itemRichData: { rawImageUrl: `${IMG}/burger_raw.png`, squareImageUrl: "http://s3-eu-west-1.amazonaws.com/x.png", texts: [{ locale: "en", friendlyDisplayName: "Burger", description: "<p>Beef burger, brioche bun.</p>" }], allergenCodes: ["cereals", "mustard"] },
            menuModifierGroups: [{ description: "Extras", sku: "30", mustSelectAnItem: false, multiSelectionPermitted: true, minimumSelection: 0, maximumSelection: 2, productModifiers: [
              { "@type": "menuProductModifier", productName: "Cheese", productPrice: 1.5, sku: "MOD-CHS" },
              { "@type": "menuProductModifier", productName: "Bacon", productPrice: 2, sku: "MOD-BCN" },
            ] }],
            productionInstructionList: [{ multiSelectionPermitted: false, productionInstructionGroupName: "Cooking", productionIntructionGroupId: 236025632784487, productionInstructionList: [{ instruction: "Medium", ikentooModifierId: 236025632784494 }, { instruction: "Well done", ikentooModifierId: 236025632784498 }] }],
          }),
          // A sub-screen: its items belong to the Burgers screen.
          { "@type": "group", id: "141948669133099", name: "Sides", menuEntry: [item("Fries", "FRY-1", 3.75), item("Mayo", "SAUCE-1", 0.5, { asSubItem: true })] },
          // A required choice with no exact price: shown, not orderable.
          item("Pizza of the day", "PIZ-1", 11, { menuModifierGroups: [{ description: "Size", mustSelectAnItem: true, multiSelectionPermitted: false, productModifiers: [{ productName: "Large", productPrice: 1.005, sku: "PIZ-L" }] }] }),
          { "@type": "menuDeal", productName: "Burger menu", sku: "DEAL-1", productPrice: 15, menuDealGroups: [] },
        ],
      },
      {
        "@type": "group", id: "141948669133050", name: "Drinks",
        menuEntry: [item("Cola", "COLA", 2.8), item("Lemonade", "LEMON", 3), item("Wine by the glass", "WINE", 6.333), item("Open item", undefined, 4), item("Fries", "FRY-1", 3.75)],
      },
      { "@type": "group", id: "141948669133077", name: "Empty", menuEntry: [] },
    ],
  };
}

export type Call = { method: string; path: string; query: URLSearchParams; body?: any; auth: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The stand-in. `state` is what it holds (tokens, webhooks, orders); `notify` posts a notification as Lightspeed does. */
export function fakeLightspeed(opts: { now?: () => number; redirectUri?: string } = {}) {
  const now = opts.now ?? Date.now;
  const redirectUri = opts.redirectUri ?? `${BASE}/oauth/callback`;
  const calls: Call[] = [];
  const state = {
    menu: menuFixture(),
    restricted: [{ sku: "COLA", count: 3 }, { sku: "LEMON", count: 0 }] as { sku: string; count: number }[],
    readiness: "READY",
    access: new Map<string, number>(),
    refresh: new Set<string>(),
    codes: new Set([CODE]),
    webhooks: new Map<string, { endpointId: string; url: string; username: string; password: string; withBasicAuth: boolean }>(),
    orders: [] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
    references: new Set<string>(),
    locations: [{ id: BL, name: "Bistro Noord Amsterdam" }] as { id: number; name: string }[],
    finance: [{ blID: BL, blName: "Bistro Noord Amsterdam", country: "NL", timezone: "Europe/Amsterdam" }] as Record<string, unknown>[],
  };
  const ok = (body: unknown, status = 200) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const issue = () => {
    const access = `acc-${randomBytes(9).toString("hex")}`;
    const refresh = `ref-${randomBytes(9).toString("hex")}`;
    state.access.set(access, now() + 1500_000);
    state.refresh.add(refresh);
    return ok({ access_token: access, expires_in: 1500, refresh_expires_in: 3_456_000, refresh_token: refresh, token_type: "Bearer", "not-before-policy": 0, session_state: "s", scope: "orders-api financial-api offline_access" });
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const auth = init.headers.authorization ?? "";
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, auth, ...(init.body ? { body: u.pathname.endsWith("/token") ? new URLSearchParams(init.body) : JSON.parse(init.body) } : {}) };
    calls.push(call);
    if (u.origin + u.pathname === `${AUTH}/token` && init.method === "POST") {
      if (auth !== `Basic ${Buffer.from(`${CLIENT.id}:${CLIENT.secret}`).toString("base64")}`) return ok({ error: "unauthorized_client" }, 401);
      const f = call.body as URLSearchParams;
      if (f.get("grant_type") === "authorization_code") {
        if (!state.codes.delete(f.get("code") ?? "") || f.get("redirect_uri") !== redirectUri) return ok({ error: "invalid_grant" }, 400);
        return issue();
      }
      if (f.get("grant_type") === "refresh_token") {
        // Single use: the one given stops working.
        if (!state.refresh.delete(f.get("refresh_token") ?? "")) return ok({ error: "invalid_grant", error_description: "Token is not active" }, 400);
        return issue();
      }
      return ok({ error: "unsupported_grant_type" }, 400);
    }
    if (u.origin !== API) return ok({ message: "Not this API" }, 404);
    const bearer = /^Bearer (.+)$/.exec(auth)?.[1] ?? "";
    if (!((state.access.get(bearer) ?? 0) > now())) return ok({ message: "Unauthorized" }, 401);
    const p = u.pathname;
    const q = u.searchParams;
    const bl = Number(q.get("businessLocationId"));
    if (p === "/o/op/data/businesses") return ok([{ name: "Bistro Noord", id: 4543, businessLocations: state.locations }]);
    if (p === "/f/data/businesses") return ok({ _embedded: { businessList: [{ businessName: "Bistro Noord", businessId: 4543, currencyCode: "EUR", businessLocations: state.finance }] }, _links: { self: { href: `${API}/f/data/businesses` } } });
    if (p === "/o/op/data/account-profiles") return ok({ businessLocationId: bl, accountProfileList: [{ id: 1, code: "takeaway", name: "Takeaway", deliveryMode: "TAKE_AWAY" }, { id: 2, code: "dinein", name: "Dine in", deliveryMode: "NONE" }] });
    if (p === "/o/op/1/menu/list") return ok(bl === BL ? [{ menuName: "Online", ikentooMenuId: MENU }] : []);
    if (p === `/o/op/2/menu/load/${MENU}`) return bl === BL ? ok(state.menu) : ok({ message: "Unknown location" }, 400);
    if (p === "/o/op/1/itemAvailability") {
      const skus = q.getAll("skus");
      const data = state.restricted.filter((r) => !skus.length || skus.includes(r.sku));
      return ok({ data, metadata: { current: { page: Number(q.get("page") ?? 0), pageSize: 100 }, total: data.length, totalPages: 1 } });
    }
    if (p === "/o/op/1/onlineOrderReadiness") return ok({ status: state.readiness, lastUpdatedAt: new Date(now()).toISOString(), onlineOrderingApiConfiguration: { enabled: true }, posStatus: { salesPeriod: "OPENED", acceptingOnlineOrders: true, availableDevices: true } });
    if (p === "/o/wh/1/webhook" && init.method === "PUT") {
      const b = call.body;
      if (!b?.endpointId || !b?.url) return ok({ message: "endpointId and url are required" }, 400);
      state.webhooks.set(b.endpointId, b);
      return ok(b);
    }
    const hook = /^\/o\/wh\/1\/webhook\/([^/]+)$/.exec(p);
    if (hook && init.method === "DELETE") return state.webhooks.delete(decodeURIComponent(hook[1])) ? ok(undefined, 204) : ok({ message: "Not found" }, 404);
    if (p === "/o/op/1/order/toGo" && init.method === "POST") {
      const b = call.body ?? {};
      const missing = ["businessLocationId", "thirdPartyReference", "endpointId", "customerInfo"].find((k) => b[k] === undefined || b[k] === null);
      if (missing || !b.customerInfo.firstName) return ok({ status: 400, error: "Bad Request", message: `${missing ?? "customerInfo.firstName"} must not be null` }, 400);
      if (b.thirdPartyReference.length > 48) return ok({ status: 400, message: "thirdPartyReference: size must be between 1 and 48" }, 400);
      if (!state.webhooks.has(b.endpointId)) return ok({ status: 400, message: "Unknown endpointId" }, 400);
      if (b.maxTimeToAttemptOrderDeliverToPos !== undefined && b.maxTimeToAttemptOrderDeliverToPos < 60000) return ok({ status: 400, message: "maxTimeToAttemptOrderDeliverToPos" }, 400);
      if (b.orderCollectionTimeAsIso8601 && Date.parse(b.orderCollectionTimeAsIso8601) <= now()) return ok({ status: 400, message: "orderCollectionTimeAsIso8601 must be in the future" }, 400);
      for (const it of b.items ?? []) if (!it.sku || !Number.isInteger(it.quantity) || it.sku.length > 25) return ok({ status: 400, message: "items: sku and quantity are required" }, 400);
      if (state.references.has(b.thirdPartyReference)) return ok({ status: "CONFLICT", msg: "Third party reference already used" }, 409);
      state.references.add(b.thirdPartyReference);
      state.orders.push(b);
      return ok({ status: "ok" });
    }
    return ok({ message: "No such call" }, 404);
  };

  /** Lightspeed posting an order notification to the webhook the order named, with the webhook's basic auth. */
  async function notify(handle: Handler, reference: string, status: string, over: { password?: string } = {}) {
    const order = state.orders.find((o) => o.thirdPartyReference === reference);
    const w = order ? state.webhooks.get(order.endpointId) : [...state.webhooks.values()][0];
    if (!w) throw new Error("no webhook");
    const u = new URL(w.url);
    const body = JSON.stringify({ thirdPartyReference: reference, businessLocationId: BL, status, type: "order", ...(status === "SUCCESS" ? { ikentooAccountIdentifier: "A78094.69" } : {}) });
    const res = await handle(new Request(`http://localhost${u.pathname}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${w.username}:${over.password ?? w.password}`).toString("base64")}` }, body }));
    return res.status;
  }

  const to = (part: string, method?: string) => calls.filter((c) => c.path.includes(part) && (!method || c.method === method));
  return { fetch, calls, to, state, notify };
}

/** The store the adapter needs outside this machine (one that survives a restart), in memory for the tests. */
export function durableKv(now: () => number): Kv {
  return Object.defineProperty(new MemoryKv(now), "durable", { value: true });
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in; `bizplug` calls it as BizPlug does, `browse` as the restaurant's browser does. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeLightspeed>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeLightspeed({ now: time.now });
  const store = opts.store ?? durableKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "lightspeed-restaurant", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), ...OAUTH_ENV, BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now, sleep: async () => void time.advance(150) });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now, contract: "order/1" });
  const prefix = new URL(BASE).pathname;
  const browse = async (path: string, cookie = "") => {
    const rel = path.startsWith(BASE) ? path.slice(BASE.length) : path;
    const res = await made.handle(new Request(`http://localhost${prefix}${rel}`, { headers: cookie ? { cookie } : {} }));
    return { status: res.status, location: res.headers.get("location"), text: await res.text(), cookie: (res.headers.get("set-cookie") ?? "").split(";")[0], type: res.headers.get("content-type") ?? "" };
  };
  /** The sign-in up to the settings page. */
  const signIn = async () => {
    const st = bizplug.state(RETURN);
    const start = await browse(`/connect?state=${encodeURIComponent(st)}&return_url=${encodeURIComponent(RETURN)}`);
    const attempt = new URL(start.location!).searchParams.get("state")!;
    const settings = await browse(`/oauth/callback?code=${CODE}&state=${attempt}`, start.cookie);
    return { state: st, start, attempt, settings, cookie: start.cookie };
  };
  /** A whole connection: sign-in, settings, BizPlug's code exchanged for the connection token. */
  const connect = async (settings: Record<string, string> = {}) => {
    system.state.codes.add(CODE);
    const s = await signIn();
    const q = new URLSearchParams({ attempt: s.attempt, menu: `${BL}.${MENU}`, profile: `${BL}.takeaway`, pickup_hours: "", lead_minutes: "20", ...settings });
    const done = await browse(`/connect/finish?${q}`, s.cookie);
    if (done.status !== 302) throw new Error(`finish answered ${done.status}: ${done.text}`);
    const code = new URL(done.location!).searchParams.get("code")!;
    const r = await bizplug.call("POST", "/v1/connect/token", { body: { code, state: s.state } });
    if (r.status !== 200) throw new Error(`connect/token answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, browse, signIn, connect };
}
