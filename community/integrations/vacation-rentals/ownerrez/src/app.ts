/**
 * The stay/1 adapter for OwnerRez (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). A connection travels sealed in its own token, a quote in its signed offer. With a personal access
 * token nothing of OwnerRez's is kept. With OwnerRez's sign-in (an OAuth app, config.ts) one thing is: the tokens
 * OwnerRez issued for the account, sealed in the store, because a renewal replaces them.
 *
 * Guests book on the business's own booking page, or on the property's own OwnerRez page (partner_link). OwnerRez's
 * API can make a booking but cannot record a payment on it and has no hold that ends by itself, so the adapter makes
 * no reservation (README: Not built, and why).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  AdapterError,
  MAX_UNITS,
  UNIT_ID,
  b64u,
  bad,
  cap,
  createKit,
  createStayApp,
  dayNumber,
  isoDay,
  json,
  page,
  plain,
  priceable,
  publicHttps,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { CredentialsRefused, GrantRefused, OwnerRezClient, Refused, claimed, requestTokens, revokeToken, savedTokens, type Auth, type OAuthClient, type OwnerRezDeps, type OwnerRezNight, type OwnerRezProperty, type SavedTokens, type TokenShelf } from "./ownerrez.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else.
 */
export type Connection = {
  /** How the adapter signs in to the OwnerRez account: its email and a personal access token, or the account's kept tokens. */
  auth: Auth;
  /** Only these properties; empty is every active property of the account (the first 50). */
  propertyIds: number[];
  /** The business's own booking page, with placeholders; empty sends guests to each property's own page. */
  bookingUrl: string;
  /** The one currency the offered properties are priced in. */
  currency: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number }; sleep?: (ms: number) => Promise<void> };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** The account's properties are read again once they are this old. */
const LISTING_MS = 60_000;
const MAX_REMEMBERED = 2_000;
/** stay/1 §10: a one-time code is good for 10 minutes. */
const CODE_MS = 10 * 60_000;
/** Tokens of a sign-in BizPlug has not exchanged the code for yet are kept this long: the code's time and a little. */
const PENDING_MS = CODE_MS + 60_000;
/**
 * An account's tokens are kept this long after they were last written, and every renewal (about every 29 days)
 * writes them again: tokens nobody uses do not stay for good. A token that does not end is kept until disconnected.
 */
const TOKENS_MS = 100 * 86_400_000;
const COOKIE = "bizplug_connect";
const ATTEMPT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const AGAIN = "Start again from Integrations in your BizPlug portal.";

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A sign-in on its way: which browser started it, the PKCE verifier, and where BizPlug wants it back. */
type Attempt = { browserHash: string; verifier: string; state: string; returnUrl: string; expiresAt: number };
/** What a one-time code stands for: a connection made by a sign-in, until BizPlug exchanges the code. */
type Handover = { id: string; user: number; currency: string; label: string; stateHash: string; at: number };

type Unit = OwnerRezProperty & { unit: string };
type Listing = { units: Unit[]; leftOut: number };

const PLACEHOLDER = /\{(unit|check_in|check_out|adults|children|guests)\}/g;

/** The business's booking page for one stay: its placeholders filled in. A page without placeholders is used as is. */
export function bookingPage(template: string, s: { unit: string; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = { unit: s.unit, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
  return template.replace(PLACEHOLDER, (_, k: string) => encodeURIComponent(values[k]));
}

/** The host of a saved booking page, or null when it is not https or its host is not written out. */
export function bookingHost(template: string): string | null {
  const t = template.trim();
  if (/[\\\u0000- \u007f]/.test(t)) return null;
  const m = /^https:\/\/([^/?#]+)/i.exec(t);
  if (!m || /[{}@:%]/.test(m[1])) return null;
  try {
    const u = new URL(`https://${m[1]}/`);
    return u.hostname && u.hostname.includes(".") ? u.hostname : null;
  } catch {
    return null;
  }
}

/**
 * Why a stay cannot be had by the calendar, or null when it can; undefined when the calendar does not say (OwnerRez
 * leaves out a night it has no data for). `nights` covers check_in to check_out, both included.
 */
export function stayProblem(nights: Map<string, OwnerRezNight>, checkIn: string, checkOut: string): string | null | undefined {
  const a = dayNumber(checkIn);
  const b = dayNumber(checkOut);
  for (let n = a; n < b; n++) {
    const d = nights.get(isoDay(n));
    if (!d) return undefined;
    // "A night marked available may still be unbookable when rules disallow the stay."
    if (d.status !== "available" || d.stayDisallowed) return "dates_unavailable";
  }
  const first = nights.get(checkIn)!;
  if (first.arrivalDisallowed) return "closed_to_arrival";
  // The rule is on the date a stay would leave on: "a stay cannot check out on the morning of this date".
  if (nights.get(checkOut)?.departureDisallowed) return "closed_to_departure";
  if (first.minNights && b - a < first.minNights) return "below_minimum_stay";
  if (first.maxNights && b - a > first.maxNights) return "above_maximum_stay";
  return null;
}

/** What OwnerRez calls a kind of charge, for a line that has no description of its own. */
const CHARGE_LABEL: Record<string, string> = { surcharge: "Fee", surcharge_other: "Fee", tax: "Tax", tax_other: "Tax" };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { oauth } = cfg;
  // OwnerRez replaces an account's tokens at every renewal. Kept in memory, a restart would end every connection
  // made by signing in.
  if (oauth && !cfg.local && !kit.store.durable)
    throw new Error("OWNERREZ_CLIENT_ID is set, so businesses sign in to OwnerRez and its renewed tokens must survive a restart: set STORE_URL=file:./data/adapters.db for one machine, or a redis:// or mongodb:// address for several (kit/README.md: The store)");
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const redirectUri = `${kit.base}/oauth/callback`;
  const sleep = deps.sleep ?? pause;

  /** A JSON value kept sealed in the store, or null when it is not there, its time is up or it does not open. */
  async function kept<V>(key: string): Promise<V | null> {
    const text = await kit.secrets.get(key);
    if (text === null) return null;
    try {
      return JSON.parse(text) as V;
    } catch {
      return null;
    }
  }
  const keep = (key: string, value: unknown, ttlMs?: number) => kit.secrets.set(key, JSON.stringify(value), ttlMs);

  /**
   * The tokens of the accounts that signed in: one entry for each OwnerRez account, sealed for its own key, so a copy
   * of the store opens nothing. Tokens no connection uses yet (a sign-in under way) are kept for PENDING_MS only.
   */
  const tokensKey = (user: number) => `oauth:${user}`;
  const shelf: TokenShelf & { forget(user: number): Promise<void> } = {
    read: (user) => kept<SavedTokens>(tokensKey(user)),
    write: (user, saved) => keep(tokensKey(user), saved, !saved.connections.length ? PENDING_MS : saved.refresh ? TOKENS_MS : undefined),
    claim: (user, ms) => kit.store.add(`renewing:${user}`, "1", ms),
    release: (user) => kit.store.delete(`renewing:${user}`),
    forget: (user) => kit.store.delete(tokensKey(user)),
  };
  const apiDeps: OwnerRezDeps = { api: cfg.api, userAgent: cfg.userAgent, fetch: kit.fetch, now: kit.now, oauth, tokens: shelf, renewing: new Map(), sleep };
  const client = (c: { auth: Auth }) => new OwnerRezClient(apiDeps, c.auth);

  // ---------- what OwnerRez says about an account ----------

  /** Where a guest books a property: the business's own page when it gave one, else the property's own page. */
  const linkable = (p: OwnerRezProperty, bookingUrl: string) => Boolean(bookingUrl) || publicHttps(p.publicUrl) !== null;

  /** The properties stay/1 can offer: an id it allows, a name, a capacity, a currency that can be passed on, a page to book on. */
  async function readListing(c: { auth: Auth; propertyIds: number[]; bookingUrl: string }): Promise<Listing & { all: OwnerRezProperty[] }> {
    const all = await client(c).properties();
    const chosen = c.propertyIds.length ? all.filter((p) => c.propertyIds.includes(p.id)) : all;
    const good = chosen.filter((p) => UNIT_ID.test(String(p.id)) && plain(p.name, 120) && priceable(p.currency) && linkable(p, c.bookingUrl));
    return { all, units: good.slice(0, MAX_UNITS).map((p) => ({ ...p, unit: String(p.id) })), leftOut: chosen.length - good.length };
  }

  /** Read once a minute for each connection: BizPlug's twenty calendars at once wait for one reading. */
  const listings = new Map<string, { at: number; value: Promise<Listing> }>();
  function keepListing(id: string, value: Promise<Listing>) {
    listings.delete(id);
    if (listings.size >= MAX_REMEMBERED) listings.delete(listings.keys().next().value!);
    listings.set(id, { at: kit.now(), value });
    value.catch(() => listings.get(id)?.value === value && listings.delete(id));
    return value;
  }
  function listingOf(conn: Connected): Promise<Listing> {
    const hit = listings.get(conn.id);
    if (hit && kit.now() - hit.at < LISTING_MS) return hit.value;
    // Only the properties in the connection's currency: BizPlug takes one per plug-in.
    return keepListing(conn.id, readListing(conn).then((l) => ({ units: l.units.filter((u) => u.currency === conn.currency), leftOut: l.leftOut })));
  }
  async function unitOf(conn: Connected, unit: string) {
    const u = (await listingOf(conn)).units.find((x) => x.unit === unit);
    if (!u) throw new AdapterError("not_found", "No such unit on this connection.");
    return u;
  }

  const labelOf = (n: number, currency: string) => cap(`OwnerRez: ${n} ${n === 1 ? "property" : "properties"} in ${currency}`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the email and personal access token, checked with OwnerRez before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
    const email = typeof f.email === "string" ? f.email.trim() : "";
    const token = typeof f.token === "string" ? f.token.trim() : "";
    // The two travel as "email:token" in HTTP Basic: no colon in the email, printable characters only.
    if (!email || email.length > 200 || !/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(email) || /[^\x21-\x7e]/.test(email)) throw bad("The email address of the OwnerRez account is required.");
    if (!/^pt_[\x21-\x7e]{1,253}$/.test(token)) throw bad("An OwnerRez personal access token is required: it starts with pt_.");
    const ids = typeof f.property_ids === "string" ? [...new Set(f.property_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (ids.some((x) => !/^[1-9]\d{0,11}$/.test(x)) || ids.length > MAX_UNITS) throw bad(`property_ids must be up to ${MAX_UNITS} OwnerRez property ids (numbers), separated by commas.`);
    const propertyIds = ids.map(Number);

    // The business's own booking page is optional: without it a guest is sent to each property's own page.
    const bookingUrl = typeof f.booking_url === "string" ? f.booking_url.trim() : "";
    if (bookingUrl) {
      const saved = bookingHost(bookingUrl);
      if (bookingUrl.length > 1000 || !saved) throw bad("booking_url must be an https address whose host is written out, without placeholders.");
      let sample: URL;
      try {
        sample = new URL(bookingPage(bookingUrl, { unit: "1", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
      } catch {
        throw bad("booking_url must be a web address.");
      }
      if (sample.protocol !== "https:" || sample.username || sample.password || sample.port || sample.hostname !== saved) throw bad("booking_url must be an https address without a port, a user name or a password.");
    }

    const auth: Auth = { kind: "pat", email, token };
    let found: Awaited<ReturnType<typeof readListing>>;
    try {
      found = await readListing({ auth, propertyIds, bookingUrl });
    } catch (e) {
      if (e instanceof CredentialsRefused) throw bad("OwnerRez does not take this email and personal access token.");
      if (e instanceof Refused) throw bad(`OwnerRez refused to list this account's properties (${e.answered}${e.reason ? ` ${e.reason}` : ""}).`);
      throw e;
    }
    const missing = propertyIds.filter((x) => !found.all.some((p) => p.id === x));
    if (missing.length) throw bad(`OwnerRez has no active property ${missing.slice(0, 5).join(", ")} on this account.`);
    const unusable = propertyIds.filter((x) => !found.units.some((u) => u.id === x));
    if (unusable.length) throw bad(`These properties have a currency this adapter cannot pass on safely, or no public page to book on (see its README): ${unusable.slice(0, 5).join(", ")}.`);
    if (!found.units.length) {
      if (!found.all.length) throw bad("This OwnerRez account has no active property with a number of guests.");
      throw bad(bookingUrl ? "None of this account's properties has a currency whose amounts this adapter can pass on safely (see its README)." : "None of this account's properties can be offered: give booking_url, the page where guests book, or set each property's public website in OwnerRez (see the README).");
    }
    const currencies = [...new Set(found.units.map((u) => u.currency))].sort();
    if (currencies.length > 1) throw bad(`These properties are in more than one currency (${currencies.join(", ")}). A BizPlug plug-in takes one: give the property ids of the properties in one currency.`);
    const currency = currencies[0];
    const conn: Connected = { id: kit.tokens.newId(), auth, propertyIds, bookingUrl, currency };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keepListing(conn.id, Promise.resolve({ units: found.units, leftOut: found.leftOut }));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found.units.length, currency) });
  }

  // ---------- connecting by signing in to OwnerRez (stay/1 §10, `redirect`) ----------

  const cookieOf = (attemptId: string, value: string, maxAge: number) => `${COOKIE}_${attemptId}=${value}; Max-Age=${maxAge}; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax`;
  const away = (location: string, cookie: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookie } });

  /** Step 1: BizPlug sent the business's browser here. On to OwnerRez's sign-in. */
  async function connectStart(app: OAuthClient, url: URL) {
    const state = url.searchParams.get("state") ?? "";
    const returnUrl = url.searchParams.get("return_url") ?? "";
    const checked = await kit.signatures.connectState(state, returnUrl);
    const invalid = `This connection link is not valid, has expired or was already opened. ${AGAIN}`;
    if (!checked) return page(400, invalid);
    const life = checked.expiresAt - kit.now();
    // One attempt per state: opening the link again starts nothing new.
    if (!(await kit.store.add(`state:${sha256(state)}`, "1", life))) return page(400, invalid);
    const id = b64u(randomBytes(24));
    const browser = b64u(randomBytes(24));
    // PKCE: the code OwnerRez sends back is of use only with this verifier, which never leaves the adapter.
    const verifier = b64u(randomBytes(48));
    await keep(`attempt:${id}`, { browserHash: sha256(browser), verifier, state, returnUrl, expiresAt: checked.expiresAt } satisfies Attempt, life);
    const to = new URL(app.authorizeUrl);
    to.searchParams.set("response_type", "code");
    to.searchParams.set("client_id", app.clientId);
    to.searchParams.set("redirect_uri", redirectUri);
    to.searchParams.set("state", id);
    to.searchParams.set("code_challenge", sha256(verifier));
    to.searchParams.set("code_challenge_method", "S256");
    return away(to.toString(), cookieOf(id, browser, Math.max(1, Math.floor(life / 1000))));
  }

  /** The one currency a sign-in offers: the one most of the account's properties are priced in (the first by name when even). */
  function mainCurrency(units: Unit[]) {
    const count = new Map<string, number>();
    for (const u of units) count.set(u.currency, (count.get(u.currency) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
  }

  /** Step 3: OwnerRez sent the browser back with its code. Exchange it, then back to BizPlug with a code of our own. */
  async function connectCallback(app: OAuthClient, req: Request, url: URL) {
    const attemptId = url.searchParams.get("state") ?? "";
    const theirCode = url.searchParams.get("code") ?? "";
    if (!attemptId) return page(400, `To connect OwnerRez to your plug-in, start from Integrations in your BizPlug portal.`);
    const again = `This connection attempt has expired or was already used. ${AGAIN}`;
    if (!ATTEMPT_ID.test(attemptId)) return page(400, again);
    // Each attempt has a cookie of its own name, so two tabs connecting at once do not undo each other.
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}_${attemptId}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    const attempt = await kept<Attempt>(`attempt:${attemptId}`);
    const left = attempt ? attempt.expiresAt - kit.now() : 0;
    // An attempt is used once: of any number of returns for it, on any instance, one goes on. It is spent whoever returns.
    if (!attempt || left <= 0 || !(await kit.store.add(`returned:${attemptId}`, "1", left))) return page(400, again);
    await kit.store.delete(`attempt:${attemptId}`);
    // The browser that comes back must be the one that started, so a link made by someone else connects nothing.
    if (!cookie || !same(sha256(cookie), attempt.browserHash)) return page(400, again);
    // The business said no in OwnerRez (error=access_denied), or OwnerRez sent no code.
    if (!theirCode || theirCode.length > 4096) return page(400, `OwnerRez did not authorize the connection. ${AGAIN}`);
    const code = b64u(randomBytes(32));
    try {
      let issued;
      try {
        issued = await requestTokens(kit.fetch, app, { code: theirCode, verifier: attempt.verifier, redirectUri });
      } catch (e) {
        if (e instanceof GrantRefused) throw bad("OwnerRez refused the authorization code.");
        throw e;
      }
      const user = issued.user;
      // OwnerRez has ended the token this app held for the account before: every connection of the account goes on
      // with the new one, so it is written at once, with the connections that were there.
      const before = await claimed(shelf, user, sleep, async () => {
        const had = await shelf.read(user);
        await shelf.write(user, savedTokens(issued, kit.now(), had?.connections ?? []));
        return had;
      });
      let found: Awaited<ReturnType<typeof readListing>>;
      try {
        found = await readListing({ auth: { kind: "oauth", user }, propertyIds: [], bookingUrl: "" });
        if (!found.units.length) throw bad(found.all.length ? "None of this account's properties can be offered: each needs a public website set in OwnerRez, where guests book, and a currency this adapter can pass on (see its README)." : "This OwnerRez account has no active property with a number of guests.");
      } catch (e) {
        // Nothing can be offered: what was just issued is not kept, unless a connection of the account uses it.
        if (!before?.connections.length) {
          await shelf.forget(user).catch(() => undefined);
          await revokeToken(kit.fetch, app, issued.access);
        }
        if (e instanceof CredentialsRefused) throw bad("OwnerRez refused the access it just gave.");
        if (e instanceof Refused) throw bad(`OwnerRez refused to list this account's properties (${e.answered}${e.reason ? ` ${e.reason}` : ""}).`);
        throw e;
      }
      const currency = mainCurrency(found.units);
      const offered = found.units.filter((u) => u.currency === currency);
      const id = kit.tokens.newId();
      void keepListing(id, Promise.resolve({ units: offered, leftOut: found.leftOut + found.units.length - offered.length }));
      await keep(`code:${sha256(code)}`, { id, user, currency, label: labelOf(offered.length, currency), stateHash: sha256(attempt.state), at: kit.now() } satisfies Handover, CODE_MS);
    } catch (e) {
      // Never the error's text unless it is this adapter's own: it may carry one of OwnerRez's answers.
      if (!(e instanceof AdapterError)) console.error(`${cfg.name}: a sign-in could not be completed`, e instanceof Error ? e.name : typeof e);
      return page(e instanceof AdapterError && e.code === "invalid_request" ? 400 : 502, `${e instanceof AdapterError ? e.message : "The connection could not be completed."} ${AGAIN}`, { "set-cookie": cookieOf(attemptId, "", 0) });
    }
    const back = new URL(attempt.returnUrl);
    back.searchParams.set("state", attempt.state);
    back.searchParams.set("code", code);
    return away(back.toString(), cookieOf(attemptId, "", 0));
  }

  /** Step 4: BizPlug exchanges our one-time code for the connection token. */
  async function connectToken(body: Record<string, unknown>) {
    const { code, state } = body;
    if (typeof code !== "string" || !code || code.length > 512 || typeof state !== "string" || !state) throw bad("code and state are required.");
    const refused = () => bad("The code is unknown, used or expired; connect again.");
    const name = sha256(code);
    const handover = await kept<Handover>(`code:${name}`);
    // A code works once: of any number of calls with it, on any instance, one goes on.
    if (!handover || !(await kit.store.add(`exchanged:${name}`, "1", CODE_MS))) throw refused();
    await kit.store.delete(`code:${name}`);
    if (!same(sha256(state), handover.stateHash) || kit.now() - handover.at >= CODE_MS) throw refused();
    // From here the connection is the business's: the account's tokens stay while a connection uses them.
    const kept_ = await claimed(shelf, handover.user, sleep, async () => {
      const saved = await shelf.read(handover.user);
      if (!saved) return false;
      await shelf.write(handover.user, { ...saved, connections: [...new Set([...saved.connections, handover.id])] });
      return true;
    });
    if (!kept_) throw bad("The connection took too long to complete; connect again.");
    const conn: Connected = { id: handover.id, auth: { kind: "oauth", user: handover.user }, propertyIds: [], bookingUrl: "", currency: handover.currency };
    return json(200, { connection_token: kit.tokens.issue(conn), label: handover.label });
  }

  /**
   * After DELETE /v1/connect. A connection made by signing in is taken off its account's tokens; when it was the
   * last one, the tokens are ended at OwnerRez and removed. Another plug-in connected to the same account goes on.
   */
  async function disconnected(conn: Connected) {
    listings.delete(conn.id);
    const a = conn.auth;
    if (a.kind !== "oauth") return;
    const drop = () =>
      claimed(shelf, a.user, sleep, async () => {
        const saved = await shelf.read(a.user);
        if (!saved) return;
        const connections = saved.connections.filter((x) => x !== conn.id);
        if (connections.length) return shelf.write(a.user, { ...saved, connections });
        await shelf.forget(a.user);
        // Best effort: the business can also remove the app in OwnerRez.
        if (oauth && !(await revokeToken(kit.fetch, oauth, saved.access))) console.error(`${cfg.name}: connection ${conn.id} was disconnected, but OwnerRez did not confirm that its access was ended.`);
      });
    try {
      await drop().catch(drop);
    } catch (e) {
      console.error(`${cfg.name}: connection ${conn.id} was disconnected, but its account's tokens could not be updated in the store.`, e instanceof Error ? e.name : typeof e);
      throw e;
    }
  }

  /**
   * OwnerRez's notice to the app's Webhook URL. One is acted on: `application_authorization_revoked`, when a business
   * removed the app in OwnerRez. Its account's tokens are dropped, so its connections answer "connect again" at once.
   * The caller is checked first: OwnerRez sends the user name and password set in the app, as HTTP Basic.
   */
  async function webhook(req: Request) {
    const hook = cfg.webhook;
    const given = /^Basic ([A-Za-z0-9+/=]{1,600})$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    if (!hook || !same(sha256(Buffer.from(given, "base64").toString("utf8")), sha256(`${hook.user}:${hook.password}`))) return new Response(null, { status: 401, headers: { "www-authenticate": "Basic" } });
    const raw = Buffer.from(await req.arrayBuffer());
    let body: unknown = null;
    if (raw.length <= 16_384) {
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        body = null;
      }
    }
    const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (b.action === "application_authorization_revoked" && Number.isSafeInteger(b.user_id) && (b.user_id as number) > 0) {
      const user = b.user_id as number;
      await claimed(shelf, user, sleep, () => shelf.forget(user));
    }
    // Every other notice (a booking, a guest) is taken and not read: nothing here uses it.
    return new Response(null, { status: 204 });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks OwnerRez, so a token that stopped working shows here (401). */
  async function status(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, { ok: units.length > 0, label: labelOf(units.length, conn.currency), units: units.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names are plain text. */
  async function units(conn: Connected) {
    const { units } = await listingOf(conn);
    return json(200, {
      units: units.map((u) => ({
        id: u.unit,
        name: plain(u.name, 120),
        max_guests: u.maxGuests,
        ...(u.bedrooms !== undefined ? { bedrooms: u.bedrooms } : {}),
        ...(u.bathrooms !== undefined ? { bathrooms: u.bathrooms } : {}),
        ...(publicHttps(u.publicUrl) ? { url: publicHttps(u.publicUrl)!.toString() } : {}),
      })),
    });
  }

  /** A calendar in another currency than the connection's is not passed on: the property changed since it connected. */
  const otherCurrency = () => new AdapterError("upstream_unavailable", "OwnerRez prices this property in another currency than when it was connected; connect the account again.");

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const u = await unitOf(conn, range.unit);
    const cal = await client(conn).calendar(u.id, range.from, range.to);
    if (cal.currency !== conn.currency) throw otherCurrency();
    const nights = new Map(cal.nights.map((d) => [d.date, d]));
    return json(200, {
      unit: u.unit,
      currency: conn.currency,
      minor_unit: true,
      days: range.dates.map((date) => {
        // A night OwnerRez left out has no data: past the booking window, so not open.
        const d = nights.get(date);
        const price = d && d.status === "available" && !d.stayDisallowed ? toMinor(d.amount, conn.currency) : null;
        const extra = {
          ...(d?.minNights && d.minNights > 1 ? { min_nights: d.minNights } : {}),
          ...(d?.arrivalDisallowed ? { closed_to_arrival: true } : {}),
          ...(d?.departureDisallowed ? { closed_to_departure: true } : {}),
        };
        return price !== null && price > 0 ? { date, available: true, price, ...extra } : { date, available: false, ...extra };
      }),
    });
  }

  /** Where a guest books this stay, or null when there is no page that can be linked to. */
  function bookingTarget(conn: Connected, u: Unit, stay: { check_in: string; check_out: string; adults: number; children: number }): string | null {
    if (!conn.bookingUrl) return publicHttps(u.publicUrl)?.toString() ?? null;
    let target: URL;
    try {
      target = new URL(bookingPage(conn.bookingUrl, { ...stay, unit: u.unit }));
    } catch {
      return null;
    }
    // Only ever to the host the business saved.
    return target.protocol === "https:" && target.hostname === bookingHost(conn.bookingUrl) ? target.toString() : null;
  }

  /**
   * stay/1 §6: OwnerRez's own price for one stay, signed. The calendar says first whether the stay can be had; the
   * price is OwnerRez's test quote for exactly this stay, whose charges are the total (the quote names none).
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const u = await unitOf(conn, stay.unit);
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: u.unit, name: plain(u.name, 120) } };
    const checkout = ["partner_link"];
    const unknown = (reason: string) => json(200, { state: "unknown", reason });
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > u.maxGuests) return unavailable("too_many_guests");

    const api = client(conn);
    // check_out too: the rule that closes a day to departure is on that day.
    const cal = await api.calendar(u.id, stay.check_in, stay.check_out);
    if (cal.currency !== conn.currency) return unknown("OwnerRez prices this property in another currency than when it was connected.");
    const nights = new Map(cal.nights.map((d) => [d.date, d]));
    const problem = stayProblem(nights, stay.check_in, stay.check_out);
    if (problem === undefined) return unknown("OwnerRez's calendar has no data for every night of the stay.");
    if (problem) return unavailable(problem);

    let charges;
    try {
      charges = await api.quote(u.id, stay);
    } catch (e) {
      // OwnerRez refused to price the stay (a rule the calendar does not show, or a request it does not take):
      // nothing is said about the stay.
      if (e instanceof Refused) return unknown("OwnerRez did not price this stay.");
      throw e;
    }
    // Every line read exactly, in minor units: one that cannot be is never rounded into a signed price.
    const lines = charges.map((c) => ({ ...c, minor: toMinor(c.amount, conn.currency) }));
    if (lines.some((c) => c.minor === null)) return unknown("OwnerRez gave a price that cannot be passed on exactly.");
    const total = lines.reduce((s, c) => s + (c.minor as number), 0);
    const rent = lines.filter((c) => c.type === "rent").reduce((s, c) => s + (c.minor as number), 0);
    if (total <= 0 || rent <= 0) return unknown("OwnerRez gave no price for this stay.");

    // What the total is made of: OwnerRez's own lines but the rent, each under its own name.
    const adjustments = lines.filter((c) => c.type !== "rent" && c.minor !== 0).map((c) => ({ label: plain(c.description, 60) || CHARGE_LABEL[c.type] || "Charge", amount: c.minor as number }));
    // The calendar's nightly rates, only where they add up to the quote's rent: they price a one-night stay.
    const rates: { date: string; nightly_rate: number | null }[] = [];
    for (let n = dayNumber(stay.check_in); n < dayNumber(stay.check_out); n++) rates.push({ date: isoDay(n), nightly_rate: toMinor(nights.get(isoDay(n))?.amount, conn.currency) });
    const breakdown = rates.every((x) => x.nightly_rate !== null) && rates.reduce((s, x) => s + (x.nightly_rate as number), 0) === rent ? rates : [];

    const target = bookingTarget(conn, u, stay);
    if (!target) return unknown("There is no booking page to link to for this property.");
    const link = kit.links.mint(conn, target, kit.now() + LINK_MS);
    const rules = { ...(u.checkIn ? { check_in_time: u.checkIn } : {}), ...(u.checkOut ? { check_out_time: u.checkOut } : {}) };
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency: conn.currency, agent_total: total, minor_unit: true, exact: true, ...(breakdown.length ? { breakdown } : {}), ...(adjustments.length ? { adjustments } : {}) },
        ...(Object.keys(rules).length ? { rules } : {}),
        booking: { checkout, direct_booking_url: link },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: partner_link only. The guest books and pays on the business's own page. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    if (body.method !== "partner_link") throw bad("This adapter books with partner_link only: the business's own booking page takes the booking and the payment.");
    const stay = kit.read.stay(body);
    const { offer } = kit.offers.read(conn, body.offer);
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    const link = (offer.booking as { direct_booking_url?: unknown } | undefined)?.direct_booking_url;
    if (kit.offers.validUntil(offer) <= kit.now() || typeof link !== "string") throw bad("The quote has expired; ask for a new one.");
    return json(200, { state: "redirect", url: link });
  }

  const handle = createStayApp<Connection>(kit, {
    // One way of connecting per deployment: OwnerRez's sign-in with an OAuth app, the form without.
    ...(oauth
      ? { connectToken, pages: async (req: Request, url: URL, path: string) => (path === "/connect" ? connectStart(oauth, url) : path === "/oauth/callback" ? connectCallback(oauth, req, url) : null) }
      : { connect }),
    ...(oauth ? { hooks: async (req: Request, _url: URL, path: string) => (path === "/webhook" ? webhook(req) : null) } : {}),
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    // A personal access token is the business's own: it ends it in OwnerRez.
    disconnected,
    status,
    units,
    calendar,
    quote,
    book,
    ...(deps.deadlines ? { deadlines: deps.deadlines } : {}),
  });
  const notes = [oauth ? "businesses connect by signing in to OwnerRez (OWNERREZ_CLIENT_ID is set)" : "businesses connect with an OwnerRez email and personal access token (no OWNERREZ_CLIENT_ID)"];
  // Only on localhost: anywhere else the adapter did not start.
  if (oauth && !kit.store.durable) notes.push("no STORE_URL: a connection made by signing in ends when this process stops");
  return { handle, cfg, kit, notes };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "ownerrez", create: (env, deps) => createAdapter(env, deps) };
