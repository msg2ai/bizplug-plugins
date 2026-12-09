/**
 * The client for OwnerRez's API v2 (https://api.ownerrez.com/help/v2, its OpenAPI document
 * https://api.ownerrez.com/openapi/v2.json and https://api.ownerrez.com/llms.txt, read 8 December 2026; the facts
 * are in docs/ownerrez-api-facts.md). The one file that is all about OwnerRez.
 *
 *   GET  /v2/properties?active=true&limit=100          { items: [Property], next_page_url }
 *   GET  /v2/calendar/{property_id}?from=&to=          { property_id, currency_code, days: [Night] }
 *   POST /v2/quotes  { property_id, arrival, departure, adults, children, test: true }
 *                                                      { charges: [ { type, description, amount } ] }
 *
 * Every call carries Accept and Content-Type application/json and a User-Agent (a call without one is refused).
 * Amounts are JSON decimals in the property's currency, with two decimals whatever the currency; an amount of zero
 * is left out. An error is { messages[], code, status, status_code }: `code` is stable, `messages` is prose and may
 * name a guest, so only the code is ever read.
 *
 * Authentication, one of two ways (config.ts decides which a deployment offers):
 *
 *   - A personal access token (`pt_...`), sent as HTTP Basic with the account's email as the user name. OwnerRez
 *     means it for an account's own use and lets one address use the tokens of two accounts in 24 hours.
 *   - OwnerRez's OAuth, for a registered app (https://www.ownerrez.com/support/articles/api-oauth-app, read
 *     9 December 2026): a bearer `at_...` token. On the app's "Standard" policy it ends after 30 days and comes with
 *     a refresh token; a renewal replaces both. OwnerRez keeps one token for each app and account: a new sign-in
 *     ends the one before. So the tokens are kept for the OwnerRez account (`user_id`), not for a connection, and
 *     every connection of that account uses the same ones (app.ts keeps them sealed in the store).
 *
 * One caller renews at a time: one in this process, and one among the instances that share the store.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/**
 * BizPlug waits 8 seconds for a read call, and the kit answers 503 at 7.5. A quote may make three calls in a row
 * (the account's properties, the calendar, the price).
 */
const READ_TIMEOUT_MS = 2_400;
/** Pages of 100 properties: an account with more than this many active ones offers its first. */
const MAX_PAGES = 5;
const RECONNECT = "OwnerRez refused this email and personal access token; connect the account again.";
const RECONNECT_OAUTH = "OwnerRez refused the saved access; connect the OwnerRez account again.";
/** A token is renewed this long before it ends. */
const RENEW_EARLY_MS = 24 * 3600_000;
/** After OwnerRez refused a token that was not due, a renewal is tried once, and not again for this long. */
const MIN_FORCED_RENEW_MS = 10 * 60_000;
/** OwnerRez documents 30 days; used only when a token answer with a refresh token leaves `expires_in` out. */
const ACCESS_SECONDS = 30 * 86_400;
const TOKEN_TIMEOUT_MS = 5_000;
/** A claim to renew ends by itself after this long. */
const CLAIM_MS = 15_000;
const CLAIM_WAIT_MS = 5_000;
const CLAIM_POLL_MS = 250;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The store has nothing for the account: every connection of it was disconnected, or the store lost it. */
const forgotten = () => new AdapterError("unauthorized", "OwnerRez's access for this connection is no longer kept; connect the OwnerRez account again.");

/** How the adapter signs in to one OwnerRez account: its email and token, or the tokens kept for its OwnerRez user id. */
export type Auth = { kind: "pat"; email: string; token: string } | { kind: "oauth"; user: number };

/** The operator's OAuth app at OwnerRez, and where OwnerRez's sign-in lives. */
export type OAuthClient = { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string; userAgent: string };

/** The Authorization header of a call. A personal access token is HTTP Basic: the account's email, then the token. */
export const authorization = (auth: Extract<Auth, { kind: "pat" }>) => `Basic ${Buffer.from(`${auth.email}:${auth.token}`, "utf8").toString("base64")}`;

/** OwnerRez answered and said no (a 4xx): it did nothing. `code` is OwnerRez's own stable code, never its prose. */
export class Refused extends AdapterError {
  readonly answered: number;
  readonly reason: string;
  constructor(answered: number, reason = "") {
    super("upstream_unavailable", `OwnerRez refused the request (${answered}${reason ? ` ${reason}` : ""}).`);
    this.answered = answered;
    this.reason = reason;
  }
}

/** OwnerRez's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "OwnerRez's rate limit was reached; try again shortly.", retryAfter);
  }
}

/** OwnerRez does not take this email and token, or the saved access (401). */
export class CredentialsRefused extends AdapterError {
  constructor(message = RECONNECT) {
    super("unauthorized", message);
  }
}

/** OwnerRez's sign-in refused a code or a refresh token (400): `reason` is its `error`, never its description. */
export class GrantRefused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`OwnerRez refused the grant${reason ? ` (${reason})` : ""}`);
    this.reason = reason;
  }
}

export type OAuthTokens = { access: string; refresh?: string; expiresIn?: number; user: number };

const basic = (o: OAuthClient) => `Basic ${Buffer.from(`${o.clientId}:${o.clientSecret}`, "utf8").toString("base64")}`;

/**
 * OwnerRez's token call: an authorization code, or a refresh token, for an access token. A form, and the app signs
 * in with HTTP Basic (its client id and secret). A token on the "Standard" policy carries `refresh_token` and
 * `expires_in`; one without them does not end.
 */
export async function requestTokens(fetchImpl: FetchLike, oauth: OAuthClient, grant: { code: string; verifier: string; redirectUri: string } | { refreshToken: string }): Promise<OAuthTokens> {
  const form = new URLSearchParams("code" in grant ? { grant_type: "authorization_code", code: grant.code, redirect_uri: grant.redirectUri, code_verifier: grant.verifier } : { grant_type: "refresh_token", refresh_token: grant.refreshToken });
  let res: Response;
  try {
    res = await fetchImpl(oauth.tokenUrl, {
      method: "POST",
      headers: { authorization: basic(oauth), accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": oauth.userAgent },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "OwnerRez's sign-in service did not answer.");
  }
  // The app's own id and secret refused: this adapter's fault, not the business's.
  if (res.status === 401 || res.status === 403) throw new AdapterError("upstream_unavailable", "OwnerRez refused this adapter's app credentials.");
  if (res.status === 400) {
    const e = (await res.json().catch(() => null)) as unknown;
    throw new GrantRefused(record(e) && typeof e.error === "string" && /^[a-z_]{1,40}$/.test(e.error) ? e.error : "");
  }
  if (res.status === 429) throw new RateLimited(retryAfterOf(res));
  if (!res.ok) throw new AdapterError("upstream_unavailable", `OwnerRez's sign-in service answered ${res.status}.`);
  const j = (await res.json().catch(() => null)) as unknown;
  if (!record(j) || typeof j.access_token !== "string" || !j.access_token || !Number.isSafeInteger(j.user_id) || (j.user_id as number) <= 0)
    throw new AdapterError("upstream_unavailable", "OwnerRez's token answer had no access token and account.");
  return {
    access: j.access_token,
    user: j.user_id as number,
    ...(typeof j.refresh_token === "string" && j.refresh_token ? { refresh: j.refresh_token } : {}),
    ...(typeof j.expires_in === "number" && j.expires_in > 0 ? { expiresIn: j.expires_in } : {}),
  };
}

/** Ends an access token at OwnerRez, and its refresh token with it. True when OwnerRez said it did. */
export async function revokeToken(fetchImpl: FetchLike, oauth: OAuthClient, access: string): Promise<boolean> {
  try {
    const res = await fetchImpl(`${oauth.tokenUrl}/${encodeURIComponent(access)}`, { method: "DELETE", headers: { authorization: basic(oauth), accept: "application/json", "user-agent": oauth.userAgent }, signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS), redirect: "manual" });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * An OwnerRez account's tokens as they are kept. `accessExpiresAt` 0: the token does not end (no refresh token).
 * `connections`: the connections that use them; the tokens go when the last one is disconnected.
 */
export type SavedTokens = { access: string; accessExpiresAt: number; refresh?: string; previousRefresh?: string; lastForcedRenewAt?: number; connections: string[] };

export const savedTokens = (t: OAuthTokens, now: number, connections: string[], previousRefresh?: string): SavedTokens => ({
  access: t.access,
  accessExpiresAt: t.refresh ? now + (t.expiresIn ?? ACCESS_SECONDS) * 1000 : 0,
  ...(t.refresh ? { refresh: t.refresh } : {}),
  ...(previousRefresh ? { previousRefresh } : {}),
  connections,
});

/** Where the tokens are kept, and who may change them (app.ts: sealed in the store, one entry for each OwnerRez account). */
export type TokenShelf = {
  read(user: number): Promise<SavedTokens | null>;
  write(user: number, tokens: SavedTokens): Promise<void>;
  /** True for one caller at a time, on any instance that shares the store. Ends by itself after `ms`. */
  claim(user: number, ms: number): Promise<boolean>;
  release(user: number): Promise<void>;
};

/** Runs `work` as the one caller that may change an account's tokens, waiting a little for another's turn to end. */
export async function claimed<V>(shelf: TokenShelf, user: number, sleep: (ms: number) => Promise<void>, work: () => Promise<V>): Promise<V> {
  for (let waited = 0; !(await shelf.claim(user, CLAIM_MS)); waited += CLAIM_POLL_MS) {
    if (waited >= CLAIM_WAIT_MS) throw new AdapterError("upstream_unavailable", "OwnerRez's access for this account is being renewed; try again shortly.", 5);
    await sleep(CLAIM_POLL_MS);
  }
  try {
    return await work();
  } finally {
    await shelf.release(user).catch(() => undefined);
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `OwnerRez's ${what} was not in the documented form.`);
const whole = (v: unknown, min: number) => (Number.isInteger(v) && (v as number) >= min ? (v as number) : undefined);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Seconds to wait after a 429: `Retry-After`, in seconds. */
function retryAfterOf(res: Response): number {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 30;
}

/** A property (PropertyViewModel), as far as stay/1 needs it. */
export type OwnerRezProperty = {
  id: number;
  /** `external_name`, the name guests see; else `name`, the internal one. */
  name: string;
  maxGuests: number;
  currency: string;
  bedrooms?: number;
  bathrooms?: number;
  /** hh:mm, the property's local time. */
  checkIn?: string;
  checkOut?: string;
  /** `public_url`: the property's public website. */
  publicUrl?: string;
};

/** One night of a property's calendar (CalendarDayModel): the date through the following morning. */
export type OwnerRezNight = {
  date: string;
  /** available, booked, blocked, gap or unavailable; anything but `available` cannot be sold. */
  status: string;
  /** `rate.amount`: rent plus adjusters for a one-night direct booking made today, without surcharges or tax. */
  amount?: unknown;
  minNights?: number;
  maxNights?: number;
  arrivalDisallowed: boolean;
  departureDisallowed: boolean;
  stayDisallowed: boolean;
};

export type OwnerRezCalendar = { currency: string; nights: OwnerRezNight[] };

/** A line of a quote (QuoteChargeModel). `type`: rent, surcharge, tax, tax_other, surcharge_other. */
export type OwnerRezCharge = { type: string; description: string; amount: unknown };

export type OwnerRezDeps = {
  api: string;
  userAgent: string;
  fetch: FetchLike;
  now: () => number;
  /** The operator's OAuth app, when this deployment has one. */
  oauth?: OAuthClient | null;
  tokens?: TokenShelf;
  /** The renewals under way in this process, by OwnerRez user id. */
  renewing?: Map<number, Promise<SavedTokens>>;
  sleep?: (ms: number) => Promise<void>;
};

/** One connection's calls. */
export class OwnerRezClient {
  private readonly deps: OwnerRezDeps;
  private readonly auth: Auth;
  constructor(deps: OwnerRezDeps, auth: Auth) {
    this.deps = deps;
    this.auth = auth;
  }

  /** The Authorization header and User-Agent of a call. `force`: OwnerRez refused the kept token, so renew it first. */
  private async credentials(force: boolean): Promise<{ authorization: string; userAgent: string }> {
    const a = this.auth;
    if (a.kind === "pat") return { authorization: authorization(a), userAgent: this.deps.userAgent };
    const { oauth, tokens, renewing } = this.deps;
    if (!oauth || !tokens || !renewing) throw new AdapterError("unauthorized", "This adapter no longer signs in to OwnerRez with an app; connect the OwnerRez account again.");
    const saved = await tokens.read(a.user);
    if (!saved) throw forgotten();
    const due = saved.accessExpiresAt > 0 && saved.accessExpiresAt - RENEW_EARLY_MS <= this.deps.now();
    if (!force && !due) return { authorization: `Bearer ${saved.access}`, userAgent: oauth.userAgent };
    // Nothing to renew with, or OwnerRez keeps refusing: the business signs in again.
    if (!saved.refresh || (force && saved.lastForcedRenewAt && this.deps.now() - saved.lastForcedRenewAt < MIN_FORCED_RENEW_MS)) {
      if (force) throw new CredentialsRefused(RECONNECT_OAUTH);
      return { authorization: `Bearer ${saved.access}`, userAgent: oauth.userAgent };
    }
    let running = renewing.get(a.user);
    if (!running) {
      running = this.renew(a.user, oauth, tokens, force, saved.access).finally(() => renewing.delete(a.user));
      renewing.set(a.user, running);
    }
    try {
      return { authorization: `Bearer ${(await running).access}`, userAgent: oauth.userAgent };
    } catch (e) {
      // A token that is due but still good is used when the renewal could not be made now.
      if (!force && saved.accessExpiresAt > this.deps.now() && e instanceof AdapterError && e.code === "upstream_unavailable") return { authorization: `Bearer ${saved.access}`, userAgent: oauth.userAgent };
      throw e;
    }
  }

  /** New tokens for the account's refresh token (or the one before it), saved before they are used. */
  private renew(user: number, oauth: OAuthClient, shelf: TokenShelf, force: boolean, had: string): Promise<SavedTokens> {
    const { deps } = this;
    return claimed(shelf, user, deps.sleep ?? pause, async () => {
      // Another instance may have renewed meanwhile.
      const fresh = await shelf.read(user);
      if (!fresh) throw forgotten();
      if (fresh.access !== had) return fresh;
      let next: OAuthTokens | null = null;
      let used = "";
      for (const refresh of [fresh.refresh, fresh.previousRefresh].filter((x): x is string => Boolean(x))) {
        try {
          next = await requestTokens(deps.fetch, oauth, { refreshToken: refresh });
          used = refresh;
          break;
        } catch (e) {
          if (!(e instanceof GrantRefused)) throw e;
        }
      }
      if (!next || next.user !== user) throw new CredentialsRefused(RECONNECT_OAUTH);
      const saved: SavedTokens = { ...savedTokens(next, deps.now(), fresh.connections, used), ...(force ? { lastForcedRenewAt: deps.now() } : fresh.lastForcedRenewAt ? { lastForcedRenewAt: fresh.lastForcedRenewAt } : {}) };
      // The new refresh token replaced the one just used: losing it would end the connection, so the write is tried twice.
      await shelf.write(user, saved).catch(() => shelf.write(user, saved));
      return saved;
    });
  }

  /**
   * One call. It ends in one of three ways, kept apart:
   *   - the answer;
   *   - OwnerRez said no and did nothing: `unauthorized` (401), RateLimited (429), Refused (any other 4xx);
   *   - it is not known what OwnerRez did: no answer in time, a 5xx, an answer that is not JSON.
   */
  private async call(method: "GET" | "POST", pathAndQuery: string, body?: unknown): Promise<unknown> {
    let res: Response;
    for (let again = false; ; again = true) {
      const who = await this.credentials(again);
      try {
        res = await this.deps.fetch(`${this.deps.api}${pathAndQuery}`, {
          method,
          headers: { authorization: who.authorization, accept: "application/json", "content-type": "application/json", "user-agent": who.userAgent },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          // Never followed: the email and token must not travel to another address.
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "OwnerRez did not answer in time.");
      }
      // A refused app token is renewed once and the call made again; a personal access token cannot be renewed.
      if (res.status === 401 && this.auth.kind === "oauth" && !again) continue;
      break;
    }
    if (res.status === 401) throw new CredentialsRefused(this.auth.kind === "oauth" ? RECONNECT_OAUTH : RECONNECT);
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) {
      // Only the code, and only when it looks like one: the messages are OwnerRez's prose.
      const e = (await res.json().catch(() => null)) as unknown;
      throw new Refused(res.status, record(e) && typeof e.code === "string" && /^[a-z_]{1,40}$/.test(e.code) ? e.code : "");
    }
    if (!res.ok) throw new AdapterError("upstream_unavailable", `OwnerRez answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "OwnerRez's answer was not JSON.");
    }
  }

  /** The next page's path and query, only when it is on OwnerRez's own API address: the call carries the token. */
  private nextPage(next: unknown): string | null {
    if (typeof next !== "string" || !next) return null;
    try {
      const u = new URL(next, this.deps.api);
      return u.origin === new URL(this.deps.api).origin && u.pathname === "/v2/properties" ? `${u.pathname}${u.search}` : null;
    } catch {
      return null;
    }
  }

  /**
   * The account's active properties, at most 500. Pages are followed by `next_page_url` exactly as OwnerRez gives
   * it, never by `offset` (refused above 0 from 5 January 2027). A property without an id, a name or a number of
   * guests is left out, and so is one that is snoozed.
   */
  async properties(): Promise<OwnerRezProperty[]> {
    const out: OwnerRezProperty[] = [];
    let path: string | null = "/v2/properties?active=true&limit=100";
    for (let page = 0; path && page < MAX_PAGES; page++) {
      const r = await this.call("GET", path);
      if (!record(r) || (r.items !== undefined && !Array.isArray(r.items))) throw broken("list of properties");
      for (const p of (r.items as unknown[] | undefined) ?? []) {
        if (!record(p) || !Number.isSafeInteger(p.id) || (p.id as number) <= 0 || p.active === false || p.is_snoozed === true) continue;
        const name = typeof p.external_name === "string" && p.external_name.trim() ? p.external_name : p.name;
        const maxGuests = whole(p.max_guests, 1);
        if (typeof name !== "string" || !name.trim() || maxGuests === undefined) continue;
        out.push({
          id: p.id as number,
          name,
          maxGuests,
          currency: typeof p.currency_code === "string" ? p.currency_code.trim().toUpperCase() : "",
          ...(whole(p.bedrooms, 0) !== undefined ? { bedrooms: whole(p.bedrooms, 0) } : {}),
          ...(whole(p.bathrooms, 0) !== undefined ? { bathrooms: whole(p.bathrooms, 0) } : {}),
          ...(typeof p.check_in === "string" && HHMM.test(p.check_in) ? { checkIn: p.check_in } : {}),
          ...(typeof p.check_out === "string" && HHMM.test(p.check_out) ? { checkOut: p.check_out } : {}),
          ...(typeof p.public_url === "string" && p.public_url.trim() ? { publicUrl: p.public_url.trim() } : {}),
        });
      }
      path = this.nextPage(r.next_page_url);
    }
    return out;
  }

  /**
   * A property's nights from `from` to `to`, both included (property-local dates). OwnerRez leaves out a night it
   * has no data for (past the booking window, before its history) and leaves `days` out when it has none.
   */
  async calendar(propertyId: number, from: string, to: string): Promise<OwnerRezCalendar> {
    const r = await this.call("GET", `/v2/calendar/${propertyId}?${new URLSearchParams({ from, to })}`);
    if (!record(r) || r.property_id !== propertyId || typeof r.currency_code !== "string" || (r.days !== undefined && !Array.isArray(r.days))) throw broken("calendar");
    const nights: OwnerRezNight[] = [];
    for (const d of (r.days as unknown[] | undefined) ?? []) {
      if (!record(d) || typeof d.date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(d.date)) continue;
      const rules = record(d.rules) ? d.rules : {};
      nights.push({
        date: d.date.slice(0, 10),
        status: typeof d.status === "string" ? d.status : "unavailable",
        ...(record(d.rate) && d.rate.amount !== undefined ? { amount: d.rate.amount } : {}),
        ...(whole(rules.min_nights, 1) !== undefined ? { minNights: whole(rules.min_nights, 1) } : {}),
        ...(whole(rules.max_nights, 1) !== undefined ? { maxNights: whole(rules.max_nights, 1) } : {}),
        arrivalDisallowed: rules.is_arrival_disallowed === true,
        departureDisallowed: rules.is_departure_disallowed === true,
        stayDisallowed: rules.is_stay_disallowed === true,
      });
    }
    return { currency: r.currency_code.trim().toUpperCase(), nights };
  }

  /**
   * OwnerRez's own price for one exact stay: a test quote, which is priced and checked against the property's rules
   * and never saved, so no guest and no quote is made in the account (without `test`, OwnerRez asks for a guest).
   * The answer has no total: it is the charges.
   */
  async quote(propertyId: number, stay: { check_in: string; check_out: string; adults: number; children: number }): Promise<OwnerRezCharge[]> {
    const r = await this.call("POST", "/v2/quotes", { property_id: propertyId, arrival: stay.check_in, departure: stay.check_out, adults: stay.adults, children: stay.children, test: true });
    if (!record(r) || !Array.isArray(r.charges)) throw broken("quote");
    // A test quote is for the stay asked: one that says otherwise is not passed on.
    if ((r.property_id !== undefined && r.property_id !== propertyId) || (typeof r.arrival === "string" && r.arrival.slice(0, 10) !== stay.check_in) || (typeof r.departure === "string" && r.departure.slice(0, 10) !== stay.check_out)) throw broken("quote");
    return r.charges.map((c) => {
      if (!record(c) || typeof c.type !== "string") throw broken("quote");
      // An amount of zero is left out by OwnerRez.
      return { type: c.type, description: typeof c.description === "string" ? c.description : "", amount: c.amount === undefined ? 0 : c.amount };
    });
  }
}
