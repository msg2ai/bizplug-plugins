/**
 * The order/1 adapter for Lightspeed Restaurant K-Series (DRAFT contract: the kit's contracts/order-1.md).
 *
 *   connect  a sign-in at Lightspeed (OAuth2 authorization code, `connect.kind: "redirect"`), then one page where the
 *            restaurant picks its location, the menu and the takeaway order profile online orders use, and its
 *            pickup hours; the adapter makes a webhook endpoint for the connection (PUT /o/wh/1/webhook)
 *   menu     GET /o/op/2/menu/load/{menuId} for that profile, with sales restrictions (GET /o/op/1/itemAvailability)
 *   quote    priced here from the menu, signed; only where tax is in the prices, and only while the location is ready
 *            for online orders (GET /o/op/1/onlineOrderReadiness)
 *   order    host_confirms: POST /o/op/1/order/toGo, unpaid, with `thirdPartyReference` the offer's mark, so a retry
 *            is answered 409 and never makes a second order; the restaurant takes it on its POS and is paid at pickup
 *   state    from the notifications Lightspeed posts to the connection's webhook (<base>/webhook/<connection id>):
 *            K-Series has no call that reads an online order back
 *   cancel   K-Series has no call that withdraws an order: 409 unless the POS already cancelled it
 *
 * Kept: the connection's OAuth tokens (sealed, renewed in the store: tokens.ts) and the notifications of its orders.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  AdapterError,
  b64u,
  bad,
  cap,
  contractOffers,
  createKit,
  createOrderApp,
  hhmm,
  isOpen,
  isoSeconds,
  json,
  page,
  parseHours,
  placeOnce,
  plain,
  priceable,
  readBasket,
  readCustomer,
  readMethod,
  readOrderExtras,
  unknownOrder,
  validZone,
  type AdapterModule,
  type Conn,
  type Day,
  type Env,
  type FetchLike,
  type Handler,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { mapMenu, priceBasket, publicMenu, type Menu } from "./menu.ts";
import { LskClient, Refused, requestTokens, type Issued, type Location, type MenuRef, type Profile } from "./system.ts";
import { createTokens, savedOf, type Saved } from "./tokens.ts";

/** A connection, sealed in its token. Nothing secret: the OAuth tokens are in the store under its id. */
export type Connection = {
  businessLocationId: number;
  name: string;
  currency: string;
  timeZone: string;
  menuId: number;
  /** The takeaway order profile's code: the menu's prices and the order's profile. */
  profile: string;
  /** The webhook endpoint made for this connection, which every order names. */
  endpointId: string;
  hours?: string;
  leadMinutes: number;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; sleep?: (ms: number) => Promise<void> };

const METHODS = ["host_confirms"];
const OFFER_MS = 10 * 60_000;
const MENU_TTL_MS = 5 * 60_000;
const QUOTE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
const DEFAULT_LEAD_MINUTES = 20;
const MAX_LOCATIONS = 10;
/** How long Lightspeed tries to bring an order to the POS (at least a minute, Create To Go Order). */
const DELIVER_MS = 5 * 60_000;
/** stay/1 §10: BizPlug's one-time code is good for 10 minutes. */
const CODE_MS = 10 * 60_000;
/** What Lightspeed said about an order is kept this long. */
const NOTICE_MS = 30 * 86_400_000;
const COOKIE = "bizplug_connect";
const ATTEMPT = /^[A-Za-z0-9_-]{16,64}$/;
const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** order/1 states by Lightspeed notification `status`, and how final each is (a later notification never goes back). */
const NOTICES: Record<string, [string, number]> = {
  SUCCESS: ["accepted", 1],
  DELIVERED: ["accepted", 1],
  READY_FOR_PICKUP: ["ready", 2],
  CLOSED: ["completed", 3],
  CANCELLED: ["cancelled", 3],
  FAILURE: ["declined", 3],
};
type Notice = { state: string; rank: number; at: number };

/** A sign-in on its way. */
type Attempt = { browserHash: string; state: string; returnUrl: string; expiresAt: number };
/** After the sign-in, while the restaurant chooses: the tokens and what it can choose from. */
type Setup = Attempt & { tokens: Saved; locations: (Location & { menus: MenuRef[]; profiles: Profile[] })[] };
type Handover = { id: string; label: string; stateHash: string; at: number };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  // The refresh token is single use and replaced at every renewal: kept in memory, a restart would end every connection.
  if (!cfg.local && !kit.store.durable) throw new Error("Lightspeed's renewed tokens must survive a restart: set STORE_URL=file:./data/adapters.db for one machine, or a redis:// or mongodb:// address for several (kit/README.md: The store)");
  const offers = contractOffers(kit, "order_offer");
  const tokens = createTokens(kit, cfg.oauth, { fetch: kit.fetch, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
  const api = { api: cfg.api, fetch: kit.fetch };
  const client = (conn: { id: string }) => new LskClient(api, (force) => tokens.access(conn.id, force));
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const redirectUri = `${kit.base}/oauth/callback`;
  const cache = new Map<string, { at: number; menu: Menu }>();

  async function kept<V>(key: string): Promise<V | null> {
    const text = await kit.secrets.get(key);
    if (text === null) return null;
    try {
      return JSON.parse(text) as V;
    } catch {
      return null;
    }
  }
  const keep = (key: string, value: unknown, ttlMs: number) => kit.secrets.set(key, JSON.stringify(value), ttlMs);
  /** The webhook's basic-auth password: made from the connection id with this adapter's key, never stored. */
  const hookPassword = (id: string) => kit.secrets.name("webhook", id);
  const hookUrl = (id: string) => `${kit.base}/webhook/${id}`;

  async function menuOf(conn: Connected, maxAge = MENU_TTL_MS): Promise<Menu> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.menu;
    const c = client(conn);
    const [raw, restricted] = await Promise.all([c.menu(conn.businessLocationId, conn.menuId, conn.profile), c.restricted(conn.businessLocationId)]);
    const menu = mapMenu(raw, conn.currency, restricted);
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), menu });
    return menu;
  }
  const hoursOf = (conn: Connected) => (conn.hours ? parseHours(conn.hours) : null);

  // ---------- order/1 ----------

  async function status(conn: Connected) {
    const [ready, menu] = await Promise.all([client(conn).readiness(conn.businessLocationId), menuOf(conn, 0)]);
    const note = ready.status === "READY" ? "" : ", not ready for online orders";
    return json(200, { ok: true, label: cap(`Lightspeed: ${conn.name} (${menu.items.length} items${note})`, 120), items: menu.items.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const hours = hoursOf(conn);
    return json(200, {
      id: String(conn.businessLocationId),
      name: conn.name,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(hours ? { hours: DAYS.flatMap((day) => (hours[day] ?? []).map(([o, c]) => ({ day, open: hhmm(o), close: c === 1440 ? "24:00" : hhmm(c) }))) } : {}),
      fulfilment: ["pickup"],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  const menu = async (conn: Connected) => json(200, publicMenu(await menuOf(conn)));

  function readyAt(conn: Connected, when: string): { at: number } | { reason: "too_soon" | "closed" } {
    const earliest = now() + conn.leadMinutes * 60_000;
    const at = when === "asap" ? earliest : Date.parse(when);
    if (at < earliest) return { reason: "too_soon" };
    const hours = hoursOf(conn);
    return hours && !isOpen(hours, at, conn.timeZone) ? { reason: "closed" } : { at };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const basket = readBasket(body, now());
    const unavailable = (problems: unknown[]) => json(200, { state: "unavailable", problems });
    if (basket.fulfilment.type !== "pickup") return unavailable([{ reason: "fulfilment_not_offered" }]);
    const time = readyAt(conn, basket.fulfilment.when);
    if ("reason" in time) return unavailable([{ reason: time.reason }]);
    const [ready, m] = await Promise.all([client(conn).readiness(conn.businessLocationId), menuOf(conn, QUOTE_FRESH_MS)]);
    if (ready.status !== "READY") return json(200, { state: "unknown", reason: "The restaurant's Lightspeed is not taking online orders right now." });
    const priced = priceBasket(m, basket);
    if ("problems" in priced) return unavailable(priced.problems);
    // Tax added at the till may differ from the menu's default (conditional tax rules): never signed.
    if (priced.lines.some((l) => !l.taxIncluded)) return json(200, { state: "unknown", reason: "This restaurant's prices do not include tax, which Lightspeed adds at the till; ask the restaurant for the total." });
    const offer = {
      ...offers.draft(conn, basket, { validMs: OFFER_MS }),
      availability: { available: true },
      lines: priced.lines.map(({ chosen: _c, taxIncluded: _t, ...l }) => l),
      price: { currency: conn.currency, minor_unit: true, exact: true, tax_included: true, subtotal: priced.subtotal, charges: [], discounts: [], taxes: [], total: priced.subtotal },
      fulfilment: { ...basket.fulfilment, ready_at: isoSeconds(time.at) },
      ordering: { methods: METHODS, payment: "at_restaurant" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  /** E.164 as Lightspeed wants it, or nothing: a phone in another form still reaches the order note. */
  const e164 = (phone?: string) => {
    const p = (phone ?? "").replace(/[\s().-]/g, "");
    return /^\+[1-9]\d{6,14}$/.test(p) ? p : undefined;
  };

  async function order(conn: Connected, body: Record<string, unknown>) {
    const method = readMethod(body, METHODS);
    const { offer, key } = offers.read(conn, body.offer);
    const basket = readBasket(body, now());
    if (!offers.same(offer, basket)) throw bad("The basket is not the one quoted.");
    const extras = readOrderExtras(body, basket);
    const customer = readCustomer(body);
    const signedTotal = (offer.price as { total: number }).total;
    const signedReady = Date.parse(String((offer.fulfilment as { ready_at?: unknown }).ready_at));
    // At most 48 characters, unique per order (Create To Go Order): the offer's mark.
    const reference = `bizplug-${key}`.slice(0, 48);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // Still on sale, at the signed price: else nothing is sent and the customer is asked to quote again.
        const priced = priceBasket(await menuOf(conn, 0), basket);
        if ("problems" in priced) throw new AdapterError("unavailable", `Something in the basket is no longer available (${priced.problems[0].reason}); ask for a new quote.`);
        if (priced.subtotal !== signedTotal) throw new AdapterError("unavailable", "The restaurant's prices changed since the quote; ask for a new one.");
        const [first, ...rest] = customer.name.split(" ");
        const phone = e164(customer.phone);
        const lineNotes = priced.lines.map((l, i) => (extras.lineNotes[i] ? `${l.quantity} x ${l.name}: ${extras.lineNotes[i]}` : "")).filter(Boolean);
        const at = Math.max(Number.isNaN(signedReady) ? 0 : signedReady, now() + 60_000);
        try {
          await client(conn).toGo({
            businessLocationId: conn.businessLocationId,
            thirdPartyReference: reference,
            endpointId: conn.endpointId,
            customerInfo: { firstName: cap(first, 128), ...(rest.length ? { lastName: cap(rest.join(" "), 128) } : {}), email: customer.email, ...(phone ? { contactNumberAsE164: phone } : {}) },
            orderNote: cap(["BizPlug", extras.note, ...lineNotes, customer.phone && !phone ? `Tel. ${customer.phone}` : ""].filter(Boolean).join(" - "), 500),
            accountProfileCode: conn.profile,
            orderCollectionTimeAsIso8601: isoSeconds(at),
            maxTimeToAttemptOrderDeliverToPos: DELIVER_MS,
            items: priced.lines.map((l) => {
              const modifiers = l.chosen.flatMap((o) => ("modifierId" in o.order ? [{ modifierId: o.order.modifierId }] : []));
              const subItems = l.chosen.flatMap((o) => ("sku" in o.order ? [{ sku: o.order.sku, quantity: 1 }] : []));
              return { sku: l.item, quantity: l.quantity, ...(modifiers.length ? { modifiers } : {}), ...(subItems.length ? { subItems } : {}) };
            }),
          });
        } catch (e) {
          // 409: this reference was used, so an earlier attempt (its answer lost) made the order.
          if (!(e instanceof Refused && e.answered === 409)) {
            if (e instanceof Refused && e.answered === 400) throw bad("Lightspeed refused the order (400).");
            throw e;
          }
        }
        return { state: "requested", id: kit.refs.mint(conn, "order", [reference]) };
      },
    });
    return json(200, answer);
  }

  const noticeKey = (connId: string, reference: string) => `notice:${connId}:${sha256(reference)}`;
  async function noticeOf(conn: Connected, id: string): Promise<{ reference: string; notice: Notice | null }> {
    const parts = kit.refs.open(conn, "order", id);
    if (!parts) throw unknownOrder();
    return { reference: parts[0], notice: await getNotice(conn.id, parts[0]) };
  }
  async function getNotice(connId: string, reference: string): Promise<Notice | null> {
    const raw = await kit.store.get(noticeKey(connId, reference));
    try {
      return raw ? (JSON.parse(raw) as Notice) : null;
    } catch {
      return null;
    }
  }

  async function orderState(conn: Connected, id: string) {
    const { notice } = await noticeOf(conn, id);
    return json(200, { id, state: notice?.state ?? "requested", ...(notice ? { updated_at: isoSeconds(notice.at) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const { notice } = await noticeOf(conn, id);
    if (notice?.state === "cancelled") return json(200, { state: "cancelled" });
    throw new AdapterError("unavailable", "Lightspeed has no way to withdraw an order once it is sent; call the restaurant to cancel it.");
  }

  // ---------- the webhook: what became of an order ----------

  async function webhook(req: Request, connId: string): Promise<Response> {
    const auth = /^Basic ([A-Za-z0-9+/=]{4,400})$/.exec(req.headers.get("authorization") ?? "")?.[1];
    const expected = Buffer.from(`bizplug:${hookPassword(connId)}`).toString("base64");
    if (!auth || !same(auth, expected)) return page(401, "Unauthorized");
    if (await kit.revoked(connId)) return page(410, "This connection has ended.");
    const raw = await req.text();
    if (raw.length > 64 * 1024) return page(413, "Too large");
    let n: Record<string, unknown>;
    try {
      n = JSON.parse(raw);
    } catch {
      return page(400, "Not JSON");
    }
    const reference = typeof n?.thirdPartyReference === "string" ? n.thirdPartyReference : "";
    const mapped = NOTICES[String(n?.status ?? "").toUpperCase()];
    // Not about an order this adapter placed, or a status it does not know: taken, and nothing changes.
    if (!reference.startsWith("bizplug-") || !mapped) return page(200, "ok");
    const before = await getNotice(connId, reference);
    if (!before || before.rank < mapped[1]) await kit.store.set(noticeKey(connId, reference), JSON.stringify({ state: mapped[0], rank: mapped[1], at: now() } satisfies Notice), NOTICE_MS);
    return page(200, "ok");
  }

  // ---------- connecting: Lightspeed's sign-in ----------

  const cookieOf = (attemptId: string, value: string, maxAge: number) => `${COOKIE}_${attemptId}=${value}; Max-Age=${maxAge}; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax`;
  const again = "This connection attempt has expired or was already used. Start again from Integrations in your BizPlug portal.";
  const cookieOk = (req: Request, attemptId: string, hash: string) => {
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}_${attemptId}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    return Boolean(cookie) && same(sha256(cookie), hash);
  };

  /** Step 1: BizPlug sent the restaurant's browser here; on to Lightspeed's sign-in. */
  async function connectStart(url: URL) {
    const state = url.searchParams.get("state") ?? "";
    const returnUrl = url.searchParams.get("return_url") ?? "";
    const checked = await kit.signatures.connectState(state, returnUrl);
    const invalid = "This connection link is not valid, has expired or was already opened. Start again from Integrations in your BizPlug portal.";
    if (!checked) return page(400, invalid);
    const life = checked.expiresAt - now();
    if (!(await kit.store.add(`state:${sha256(state)}`, "1", life))) return page(400, invalid);
    const id = b64u(randomBytes(24));
    const browser = b64u(randomBytes(24));
    await keep(`attempt:${id}`, { browserHash: sha256(browser), state, returnUrl, expiresAt: checked.expiresAt } satisfies Attempt, life);
    const to = new URL(cfg.oauth.authorizeUrl);
    to.searchParams.set("client_id", cfg.oauth.clientId);
    to.searchParams.set("response_type", "code");
    to.searchParams.set("redirect_uri", redirectUri);
    to.searchParams.set("scope", cfg.oauth.scope);
    to.searchParams.set("state", id);
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookieOf(id, browser, Math.max(1, Math.floor(life / 1000))) } });
  }

  /** What the restaurant can choose from: its locations with a currency and time zone, their menus and takeaway profiles. */
  async function choices(access: string): Promise<Setup["locations"]> {
    const c = new LskClient(api, async () => access);
    const all = (await c.locations()).filter((l) => l.currency && priceable(l.currency) && l.timeZone && validZone(l.timeZone)).slice(0, MAX_LOCATIONS);
    return Promise.all(all.map(async (l) => ({ ...l, menus: await c.menus(l.id), profiles: (await c.profiles(l.id)).filter((p) => p.deliveryMode === "TAKE_AWAY") })));
  }

  function form(attemptId: string, s: Setup, error = ""): Response {
    const usable = s.locations.filter((l) => l.menus.length && l.profiles.length);
    const option = (value: string, label: string) => `<option value="${esc(value)}">${esc(label)}</option>`;
    const where = (l: Location) => (s.locations.length > 1 ? `${l.businessName ? `${l.businessName}, ` : ""}${l.name}: ` : "");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Lightspeed to BizPlug</title></head><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem">
<h1>Connect Lightspeed to BizPlug</h1>${error ? `<p role="alert" style="color:#b00020">${esc(error)}</p>` : ""}
<form method="get" action="${esc(`${kit.base}/connect/finish`)}"><input type="hidden" name="attempt" value="${esc(attemptId)}">
<p><label>Menu online orders show<br><select name="menu" required>${usable.flatMap((l) => l.menus.map((m) => option(`${l.id}.${m.id}`, `${where(l)}${m.name}`))).join("")}</select></label></p>
<p><label>Takeaway order profile (its prices are the menu's)<br><select name="profile" required>${usable.flatMap((l) => l.profiles.map((p) => option(`${l.id}.${p.code}`, `${where(l)}${p.name}`))).join("")}</select></label></p>
<p><label>Pickup hours (optional)<br><input name="pickup_hours" placeholder="mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30" style="width:100%"></label><br><small>Empty: any time, and you take each order on your POS.</small></p>
<p><label>Minutes to prepare an order<br><input name="lead_minutes" inputmode="numeric" value="${DEFAULT_LEAD_MINUTES}"></label></p>
<p><button type="submit">Connect</button></p></form></body></html>`;
    return new Response(html, { status: error ? 400 : 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
  }

  /** Step 2: Lightspeed sent the browser back with its code. Exchanged here; then the restaurant chooses. */
  async function connectCallback(req: Request, url: URL) {
    const attemptId = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    if (!ATTEMPT.test(attemptId)) return page(400, "To connect Lightspeed to your plug-in, start from Integrations in your BizPlug portal.");
    if (!code || code.length > 4096) return page(400, "Lightspeed did not authorize the connection. Start again from Integrations in your BizPlug portal.");
    const attempt = await kept<Attempt>(`attempt:${attemptId}`);
    const left = attempt ? attempt.expiresAt - now() : 0;
    if (!attempt || left <= 0 || !(await kit.store.add(`returned:${attemptId}`, "1", left))) return page(400, again);
    await kit.store.delete(`attempt:${attemptId}`);
    if (!cookieOk(req, attemptId, attempt.browserHash)) return page(400, again);
    let issued: Issued;
    let locations: Setup["locations"];
    try {
      issued = await requestTokens(kit.fetch, cfg.oauth, { code, redirectUri });
      locations = await choices(issued.access);
    } catch (e) {
      if (!(e instanceof AdapterError)) console.error(`${cfg.name}: a sign-in could not be completed`, e instanceof Error ? e.name : typeof e);
      return page(e instanceof Refused ? 400 : 502, `${e instanceof Refused ? "Lightspeed refused the sign-in." : "Lightspeed could not be reached."} Start again from Integrations in your BizPlug portal.`);
    }
    if (!locations.some((l) => l.menus.length && l.profiles.length))
      return page(400, "No location of this Lightspeed account has a menu, a takeaway order profile, a currency and a time zone that online orders could use. Set up online ordering in Lightspeed, then start again from Integrations in your BizPlug portal.");
    const setup: Setup = { ...attempt, tokens: savedOf(issued, now()), locations };
    await keep(`setup:${attemptId}`, setup, left);
    return form(attemptId, setup);
  }

  /** Step 3: the restaurant chose. The connection is made, its webhook too, and the browser goes back to BizPlug. */
  async function connectFinish(req: Request, url: URL) {
    const attemptId = url.searchParams.get("attempt") ?? "";
    if (!ATTEMPT.test(attemptId)) return page(400, again);
    const setup = await kept<Setup>(`setup:${attemptId}`);
    const left = setup ? setup.expiresAt - now() : 0;
    if (!setup || left <= 0 || !cookieOk(req, attemptId, setup.browserHash)) return page(400, again);
    const [blMenu, menuText] = (url.searchParams.get("menu") ?? "").split(".");
    const profileValue = url.searchParams.get("profile") ?? "";
    const dot = profileValue.indexOf(".");
    const loc = setup.locations.find((l) => String(l.id) === blMenu);
    const menuRef = loc?.menus.find((m) => String(m.id) === menuText);
    const profile = loc && profileValue.slice(0, dot) === blMenu ? loc.profiles.find((p) => p.code === profileValue.slice(dot + 1)) : undefined;
    if (!loc || !menuRef || !profile) return form(attemptId, setup, "Choose a menu and a takeaway order profile of the same location.");
    const hours = (url.searchParams.get("pickup_hours") ?? "").trim();
    if (hours && (hours.length > 300 || !parseHours(hours))) return form(attemptId, setup, "Pickup hours must read like: mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30");
    const leadText = (url.searchParams.get("lead_minutes") ?? "").trim();
    const leadMinutes = leadText ? Number(leadText) : DEFAULT_LEAD_MINUTES;
    if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 24 * 60) return form(attemptId, setup, "Minutes to prepare must be a whole number, at most 1440.");
    // Used once, on any instance.
    if (!(await kit.store.add(`finished:${attemptId}`, "1", left))) return page(400, again);
    await kit.store.delete(`setup:${attemptId}`);
    const id = kit.tokens.newId();
    const conn: Connection = { businessLocationId: loc.id, name: cap(plain(loc.name, 80) || `Location ${loc.id}`, 80), currency: loc.currency!, timeZone: loc.timeZone!, menuId: menuRef.id, profile: profile.code, endpointId: `bizplug-${id}`.slice(0, 64), ...(hours ? { hours } : {}), leadMinutes };
    const code = b64u(randomBytes(32));
    try {
      await tokens.write(id, setup.tokens, CODE_MS + 60_000);
      const c = client({ id });
      await c.createWebhook({ endpointId: conn.endpointId, url: hookUrl(id), username: "bizplug", password: hookPassword(id) });
      const m = mapMenu(await c.menu(conn.businessLocationId, conn.menuId, conn.profile), conn.currency, new Map());
      if (!m.items.length) throw bad("This menu has no item with a SKU that online orders could use.");
      const label = cap(`Lightspeed: ${conn.name} (${m.items.length} items)`, 120);
      await keep(`code:${sha256(code)}`, { id, label, stateHash: sha256(setup.state), at: now(), conn } satisfies Handover & { conn: Connection }, CODE_MS);
    } catch (e) {
      await tokens.forget(id).catch(() => undefined);
      if (!(e instanceof AdapterError)) console.error(`${cfg.name}: a connection could not be completed`, e instanceof Error ? e.name : typeof e);
      return page(e instanceof AdapterError && e.code === "invalid_request" ? 400 : 502, `${e instanceof AdapterError && e.code === "invalid_request" ? e.message : "Lightspeed could not complete the connection."} Start again from Integrations in your BizPlug portal.`);
    }
    const back = new URL(setup.returnUrl);
    back.searchParams.set("state", setup.state);
    back.searchParams.set("code", code);
    return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookieOf(attemptId, "", 0) } });
  }

  /** Step 4: BizPlug exchanges the one-time code for the connection token. */
  async function connectToken(body: Record<string, unknown>) {
    const { code, state } = body;
    if (typeof code !== "string" || !code || code.length > 512 || typeof state !== "string" || !state) throw bad("code and state are required.");
    const refused = () => bad("The code is unknown, used or expired; connect again.");
    const name = sha256(code);
    const handover = await kept<Handover & { conn: Connection }>(`code:${name}`);
    if (!handover || !(await kit.store.add(`exchanged:${name}`, "1", CODE_MS))) throw refused();
    await kit.store.delete(`code:${name}`);
    if (!same(sha256(state), handover.stateHash) || now() - handover.at >= CODE_MS) {
      await tokens.forget(handover.id);
      throw refused();
    }
    const saved = await tokens.read(handover.id);
    if (!saved) throw bad("The connection took too long to complete; connect again.");
    await tokens.write(handover.id, saved);
    return json(200, { connection_token: kit.tokens.issue({ id: handover.id, ...handover.conn }), label: handover.label });
  }

  async function disconnected(conn: Connected) {
    cache.delete(conn.id);
    // The webhook first, while the access still works; then the tokens. Lightspeed's grant itself ends when the
    // refresh token is not used for 40 days.
    await client(conn).deleteWebhook(conn.endpointId).catch(() => undefined);
    await tokens.forget(conn.id).catch(() => tokens.forget(conn.id));
  }

  const inner = createOrderApp<Connection>(kit, {
    connectToken,
    pages: async (req, url, path) => (path === "/connect" ? connectStart(url) : path === "/oauth/callback" ? connectCallback(req, url) : path === "/connect/finish" ? connectFinish(req, url) : null),
    disconnected,
    status,
    location,
    menu,
    quote,
    order,
    orderState,
    cancel,
  });

  /** Lightspeed's notifications are POSTs to <base>/webhook/<connection id>; everything else is the kit's. */
  const handle: Handler = async (req) => {
    const path = new URL(req.url).pathname;
    const hook = req.method === "POST" && path.startsWith(`${basePath}/webhook/`) ? /^([A-Za-z0-9_-]{8,64})$/.exec(path.slice(basePath.length + "/webhook/".length))?.[1] : undefined;
    if (!hook) return inner(req);
    try {
      return await webhook(req, hook);
    } catch {
      return page(503, "Try again.");
    }
  };
  return { handle, cfg, kit, contract: "order/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = {
  id: "lightspeed-restaurant",
  // Served with others (server.mts), it is skipped with a log line while these are missing instead of stopping them all.
  needs: { env: ["LIGHTSPEED_RESTAURANT_CLIENT_ID", "LIGHTSPEED_RESTAURANT_CLIENT_SECRET"], durableStore: true },
  create: (env, deps) => createAdapter(env, deps),
};
