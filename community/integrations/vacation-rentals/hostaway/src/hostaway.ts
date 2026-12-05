/**
 * The client for Hostaway's public API (https://api.hostaway.com/documentation; anchors below are on that page), and
 * the keeping of its access tokens. The one file that is all about Hostaway.
 *
 *   POST /v1/accessTokens                       form: grant_type=client_credentials, client_id=<account id>,
 *                                               client_secret, scope=general  ->  { token_type, expires_in, access_token }
 *                                               (#authentication; this answer has no status/result envelope)
 *   GET  /v1/listings?limit=&offset=&specialStatus[]=active          { status, result: [Listing], count, ... }
 *   GET  /v1/listings/{id}/calendar?startDate=&endDate=              { status, result: [Calendar day] }
 *   POST /v1/listings/{id}/calendar/priceDetails  { startingDate, endingDate, numberOfGuests, version: 2 }
 *                                               { status, result: { totalPrice, components: [ { type, name, title, total, isIncludedInTotalPrice } ] } }
 *
 * Every call but the first carries `Authorization: Bearer <access token>` and `Cache-control: no-cache`. Amounts are
 * JSON numbers in the listing's currency (major unit); booleans are 0 or 1 (#introduction). A refusal is
 * `{ status: "fail", message }` or `{ status: "fail", result }`. A 403 means "access denied", which the documentation
 * says to read as a token that ended (#working-with-authorization-token), though some validation errors are 403 too.
 *
 * Tokens. Hostaway says to make a token once and reuse it until it ends or is refused, and that it works one second
 * after it was made. The documentation gives it 24 months; its example's expires_in is about 184 days, so what
 * Hostaway answers is used. It states no limit on how many tokens an account may make. A token belongs to the
 * account id and secret it was made for, not to a connection: it is kept sealed in the store under a keyed name of
 * the two, and every connection made with them uses it. A token Hostaway refuses is replaced once, and a
 * replacement is not asked for again within a minute.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read call; a read here may first make a token (and wait its one second). */
const READ_TIMEOUT_MS = 3_000;
const TOKEN_TIMEOUT_MS = 3_000;
/** A token is replaced this long before it ends. */
const REFRESH_EARLY_MS = 24 * 3600_000;
/** A token refused although it is this new is not replaced again: the account id or the secret is wrong. */
const MIN_FORCED_REFRESH_MS = 60_000;
/** A token works one second after Hostaway made it (#authentication). */
const TOKEN_READY_MS = 1_100;
const MAX_CACHED = 5_000;
const RECONNECT = "Hostaway refused this account id and API key; connect the account again.";

/** Hostaway answered and said no (a 4xx): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Hostaway refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** Hostaway's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Hostaway's rate limit was reached; try again shortly.", retryAfter);
  }
}

/** Hostaway does not take this account id and secret. */
export class CredentialsRefused extends AdapterError {
  constructor() {
    super("unauthorized", RECONNECT);
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Hostaway's ${what} was not in the documented form.`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Seconds to wait after a 429. `X-RateLimit-Retry-After` is a Unix time in seconds, not a delay (#rate-limits);
 * a plain Retry-After is read as a delay.
 */
function retryAfterOf(res: Response, now: number): number {
  const at = Number(res.headers.get("x-ratelimit-retry-after"));
  if (Number.isFinite(at) && at > 1e9) return Math.min(Math.max(1, Math.ceil(at - now / 1000)), 600);
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 10;
}

export type HostawayListing = {
  id: number;
  name: string;
  personCapacity: number;
  currencyCode: string;
  bedroomsNumber?: number;
  bathroomsNumber?: number;
  description?: string;
  checkInTimeStart?: number;
  checkOutTime?: number;
};

/** One day of a listing's calendar (#calendar-day-object). */
export type HostawayDay = {
  date: string;
  isAvailable: boolean;
  price?: unknown;
  minimumStay?: number;
  maximumStay?: number;
  closedOnArrival: boolean;
  closedOnDeparture: boolean;
};

/** A part of a price (#price-component-object). */
export type HostawayComponent = { type: string; name: string; title: string; total: unknown; included: boolean };
export type HostawayPrice = { totalPrice: unknown; components: HostawayComponent[] };

/** An access token as it is kept: the token, when it ends and when Hostaway made it (ms). */
export type Access = { token: string; expiresAt: number; at: number };

/** Where tokens are kept for every instance: app.ts seals them in the store under the credentials' name. */
export type TokenShelf = {
  read(name: string): Promise<Access | null>;
  write(name: string, access: Access, ttlMs: number): Promise<void>;
};

/** Whose token: `name` stands for the account id and the secret (kit.secrets.name). */
export type Credentials = { name: string; accountId: string; apiKey: string };

export type HostawayDeps = { api: string; fetch: FetchLike; now: () => number; shelf: TokenShelf; sleep?: (ms: number) => Promise<void>; log: string };

/** Asks Hostaway for a token: one form-encoded POST. */
async function requestToken(deps: HostawayDeps, c: Credentials): Promise<Access> {
  let res: Response;
  try {
    res = await deps.fetch(`${deps.api}/v1/accessTokens`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cache-control": "no-cache", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.accountId, client_secret: c.apiKey, scope: "general" }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Hostaway did not answer in time.");
  }
  if (res.status === 429) throw new RateLimited(retryAfterOf(res, deps.now()));
  if (res.status >= 400 && res.status < 500) throw new CredentialsRefused();
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Hostaway answered ${res.status}.`);
  const r = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!record(r) || typeof r.access_token !== "string" || !r.access_token) throw broken("access token");
  const ttl = Number.isSafeInteger(r.expires_in) && (r.expires_in as number) > 0 ? (r.expires_in as number) * 1000 : 30 * 24 * 3600_000;
  const at = deps.now();
  return { token: r.access_token, expiresAt: at + ttl, at };
}

/** The access tokens of every Hostaway account this process serves. */
export class HostawayTokens {
  private readonly deps: HostawayDeps;
  private readonly cache = new Map<string, Access>();
  private readonly renewing = new Map<string, Promise<Access>>();
  constructor(deps: HostawayDeps) {
    this.deps = deps;
  }

  private usable(a: Access, refused?: string) {
    return a.token !== refused && a.expiresAt - REFRESH_EARLY_MS > this.deps.now();
  }

  private hold(name: string, a: Access) {
    this.cache.delete(name);
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(name, a);
    return a;
  }

  /** A token to call with: the one kept for these credentials, else a new one. `refused`: Hostaway just refused it. */
  async token(c: Credentials, refused?: string): Promise<string> {
    const held = this.cache.get(c.name);
    if (held && this.usable(held, refused)) return held.token;
    // One renewal per account in this process, however many calls wait for it.
    const key = `${c.name}|${refused ?? ""}`;
    let running = this.renewing.get(key);
    if (!running) {
      running = this.renew(c, refused).finally(() => this.renewing.delete(key));
      this.renewing.set(key, running);
    }
    return (await running).token;
  }

  /** Forgets a token Hostaway refused at a check (connect), so that nothing uses it again here. */
  forget(name: string) {
    this.cache.delete(name);
  }

  private async renew(c: Credentials, refused: string | undefined): Promise<Access> {
    const found = await this.deps.shelf.read(c.name).catch(() => null);
    if (found && this.usable(found, refused)) return this.hold(c.name, found);
    if (refused !== undefined) {
      const last = Math.max(found?.at ?? 0, this.cache.get(c.name)?.at ?? 0);
      if (last && this.deps.now() - last < MIN_FORCED_REFRESH_MS) throw new CredentialsRefused();
    }
    const access = await requestToken(this.deps, c);
    this.hold(c.name, access);
    try {
      await this.deps.shelf.write(c.name, access, Math.max(1_000, access.expiresAt - this.deps.now()));
    } catch {
      // Never the token itself. This process holds it; another instance asks Hostaway for one of its own.
      console.error(`${this.deps.log}: Hostaway's access token could not be written to the store`);
    }
    // It works one second after it was made.
    await (this.deps.sleep ?? sleep)(TOKEN_READY_MS);
    return access;
  }
}

/** One connection's calls. `access` gives the token to call with; given a refused one, another. */
export class HostawayClient {
  private readonly deps: HostawayDeps;
  private readonly access: (refused?: string) => Promise<string>;
  constructor(deps: HostawayDeps, access: (refused?: string) => Promise<string>) {
    this.deps = deps;
    this.access = access;
  }

  /**
   * One call, answering `result`. It ends in one of three ways, kept apart:
   *   - the answer;
   *   - Hostaway said no and did nothing: `unauthorized`, RateLimited (429), Refused (other 4xx or status "fail");
   *   - it is not known what Hostaway did: no answer in time, a 5xx, an answer that is not JSON.
   * A 401 or 403 is first read as a token that ended: a new token is made once and the call made again.
   */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let refused: string | undefined;
    for (;;) {
      const token = await this.access(refused);
      let res: Response;
      try {
        res = await this.deps.fetch(`${this.deps.api}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "cache-control": "no-cache", accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          // Never followed: the token must not travel to another address.
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Hostaway did not answer in time.");
      }
      if ((res.status === 401 || res.status === 403) && refused === undefined) {
        refused = token;
        continue;
      }
      // Refused again with a new token: the account no longer lets this key in.
      if (res.status === 401 || res.status === 403) throw new CredentialsRefused();
      if (res.status === 429) throw new RateLimited(retryAfterOf(res, this.deps.now()));
      if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
      if (!res.ok) throw new AdapterError("upstream_unavailable", `Hostaway answered ${res.status}.`);
      let r: unknown;
      try {
        r = await res.json();
      } catch {
        throw new AdapterError("upstream_unavailable", "Hostaway's answer was not JSON.");
      }
      if (record(r) && r.status === "fail") throw new Refused(res.status);
      if (!record(r) || r.status !== "success" || !("result" in r)) throw broken("answer");
      return r.result;
    }
  }

  /** The account's active listings (not archived), at most 500. A listing without an id, a name or a capacity is left out. */
  async listings(): Promise<HostawayListing[]> {
    const out: HostawayListing[] = [];
    for (let offset = 0; offset < 500; offset += 100) {
      const q = new URLSearchParams({ limit: "100", offset: String(offset) });
      q.append("specialStatus[]", "active");
      const page = await this.call("GET", `/v1/listings?${q}`);
      if (!Array.isArray(page)) throw broken("list of listings");
      for (const l of page) {
        if (!record(l) || !Number.isSafeInteger(l.id) || (l.id as number) <= 0 || l.specialStatus === "archived") continue;
        const name = typeof l.externalListingName === "string" && l.externalListingName.trim() ? l.externalListingName : l.name;
        if (typeof name !== "string" || !Number.isInteger(l.personCapacity)) continue;
        const int = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
        out.push({
          id: l.id as number,
          name,
          personCapacity: l.personCapacity as number,
          currencyCode: typeof l.currencyCode === "string" ? l.currencyCode.trim().toUpperCase() : "",
          ...(int(l.bedroomsNumber) !== undefined ? { bedroomsNumber: int(l.bedroomsNumber) } : {}),
          ...(int(l.bathroomsNumber) !== undefined ? { bathroomsNumber: int(l.bathroomsNumber) } : {}),
          ...(typeof l.description === "string" ? { description: l.description } : {}),
          ...(int(l.checkInTimeStart) !== undefined && (l.checkInTimeStart as number) <= 23 ? { checkInTimeStart: l.checkInTimeStart as number } : {}),
          ...(int(l.checkOutTime) !== undefined && (l.checkOutTime as number) <= 23 ? { checkOutTime: l.checkOutTime as number } : {}),
        });
      }
      if (page.length < 100) break;
    }
    return out;
  }

  /** The days of a listing's calendar from `from` to `to`. */
  async calendar(listingId: number, from: string, to: string): Promise<HostawayDay[]> {
    const r = await this.call("GET", `/v1/listings/${listingId}/calendar?${new URLSearchParams({ startDate: from, endDate: to })}`);
    if (!Array.isArray(r)) throw broken("calendar");
    const flag = (v: unknown) => v === 1 || v === true;
    const int = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : undefined);
    return r
      .filter((d): d is Record<string, unknown> => record(d) && typeof d.date === "string")
      .map((d) => ({
        date: (d.date as string).slice(0, 10),
        isAvailable: flag(d.isAvailable),
        price: d.price,
        ...(int(d.minimumStay) ? { minimumStay: int(d.minimumStay) } : {}),
        ...(int(d.maximumStay) ? { maximumStay: int(d.maximumStay) } : {}),
        closedOnArrival: flag(d.closedOnArrival),
        closedOnDeparture: flag(d.closedOnDeparture),
      }));
  }

  /** Hostaway's own price for one exact stay (#calculate-reservation-price, version 2). */
  async price(listingId: number, checkIn: string, checkOut: string, guests: number): Promise<HostawayPrice> {
    const r = await this.call("POST", `/v1/listings/${listingId}/calendar/priceDetails`, { startingDate: checkIn, endingDate: checkOut, numberOfGuests: guests, version: 2 });
    if (!record(r) || !("totalPrice" in r) || !Array.isArray(r.components)) throw broken("price");
    return {
      totalPrice: r.totalPrice,
      components: r.components
        .filter((c): c is Record<string, unknown> => record(c) && typeof c.type === "string")
        .map((c) => ({ type: c.type as string, name: typeof c.name === "string" ? c.name : "", title: typeof c.title === "string" ? c.title : "", total: c.total, included: c.isIncludedInTotalPrice === 1 || c.isIncludedInTotalPrice === true })),
    };
  }
}
