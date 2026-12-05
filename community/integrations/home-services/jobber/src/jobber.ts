/**
 * Jobber's GraphQL API (https://developer.getjobber.com/docs), one client per connection.
 *
 * Every call is a POST to one endpoint with `Authorization: Bearer <access token>` and the API version in
 * `X-JOBBER-GRAPHQL-VERSION` (required; versions are dated and supported for at least 12 months). Access comes from
 * Jobber's OAuth 2.0 authorization code flow (with PKCE, which Jobber recommends): an access token lives 60 minutes
 * and is renewed with the refresh token. With Refresh Token Rotation, on for every app made after 2 January 2024,
 * each renewal returns a new refresh token and the one before stops working at once, so the newest pair is the one
 * thing about a connection that has to be remembered (app.ts keeps it sealed in the store). One caller renews at a
 * time: one in this process, and one among the instances that share the store; the others use what it saves.
 *
 * Limits (Jobber "API Rate Limits"): 2,500 requests per 5 minutes per app and account, and a query-cost bucket of
 * 10,000 points restored at 500 a second. A throttled call answers a GraphQL error with `extensions.code:
 * "THROTTLED"` and `extensions.cost.throttleStatus`; the adapter answers 503 with the seconds the bucket needs.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";
import type { OAuthApp } from "./config.ts";

/** A refusal (a GraphQL error, a mutation's userErrors, a 4xx) the contract has no word for; the caller decides. */
export class JobberError extends Error {
  readonly status: number;
  readonly messages: string[];
  constructor(status: number, messages: string[]) {
    super(`Jobber answered ${status}${messages.length ? `: ${messages.join("; ").slice(0, 200)}` : ""}`);
    this.status = status;
    this.messages = messages;
  }
}

/** Jobber documents 60 minutes; used when neither `expires_in` nor the token's own `exp` says. */
const ACCESS_SECONDS = 3600;
const REFRESH_EARLY_MS = 5 * 60_000;
const MIN_FORCED_REFRESH_MS = 10 * 60_000;
/** BizPlug waits 8 seconds for a read: a renewal and two calls fit. */
const TIMEOUT_MS = 3_500;
const RENEW_CLAIM_MS = 15_000;
const RENEW_WAIT_MS = 5_000;
const RENEW_POLL_MS = 250;
const RECONNECT = "Jobber refused the saved access; connect the Jobber account again.";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const forgotten = () => new AdapterError("unauthorized", "Jobber's access for this connection is no longer kept; connect the Jobber account again.");

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

/** The `exp` of a JWT access token (Jobber's are JWTs), unchecked: only to know when to renew. */
function jwtExp(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const exp = JSON.parse(Buffer.from(part, "base64url").toString("utf8")).exp;
    return typeof exp === "number" && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export type OAuthTokens = { access: string; refresh: string; accessExpiresAt: number };

/** Jobber's token endpoint (form-encoded): an authorization code (with the PKCE verifier) or a refresh token, for tokens. */
export async function requestTokens(fetchImpl: FetchLike, app: OAuthApp, grant: { code: string; verifier: string } | { refreshToken: string }, now: number): Promise<OAuthTokens> {
  const form = new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret });
  if ("code" in grant) {
    form.set("grant_type", "authorization_code");
    form.set("code", grant.code);
    form.set("redirect_uri", app.redirectUri);
    form.set("code_verifier", grant.verifier);
  } else {
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", grant.refreshToken);
  }
  let res: Response;
  try {
    res = await fetchImpl(app.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form.toString(), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
  } catch {
    throw new AdapterError("upstream_unavailable", "Jobber's sign-in service did not answer.");
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    const refused = (await bodyOf(res)) as { error?: unknown } | null;
    if (refused?.error === "invalid_client") throw new AdapterError("upstream_unavailable", "Jobber refused this adapter's app credentials.");
    throw new JobberError(res.status, typeof refused?.error === "string" ? [refused.error] : []);
  }
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Jobber's sign-in service answered ${res.status}.`);
  const j = (await bodyOf(res)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | null;
  if (typeof j?.access_token !== "string" || !j.access_token || typeof j.refresh_token !== "string" || !j.refresh_token)
    throw new AdapterError("upstream_unavailable", "Jobber's token answer had no access and refresh token.");
  const at = typeof j.expires_in === "number" && j.expires_in > 0 ? now + j.expires_in * 1000 : (jwtExp(j.access_token) ?? now + ACCESS_SECONDS * 1000);
  return { access: j.access_token, refresh: j.refresh_token, accessExpiresAt: at };
}

export type SavedTokens = OAuthTokens & { lastForcedRefreshAt?: number };

/** Where a connection's tokens are kept, and who may renew them (app.ts: sealed in the store, one entry per connection). */
export type TokenShelf = {
  read(connectionId: string): Promise<SavedTokens | null>;
  write(connectionId: string, tokens: SavedTokens): Promise<void>;
  forget(connectionId: string): Promise<void>;
  /** True once the business disconnected, on any instance: from then on nothing is written for the connection. */
  ended(connectionId: string): Promise<boolean>;
  claim(connectionId: string, ms: number): Promise<boolean>;
  release(connectionId: string): Promise<void>;
};

export type JobberDeps = {
  graphqlUrl: string;
  apiVersion: string;
  app: OAuthApp;
  fetch: FetchLike;
  now: () => number;
  tokens: TokenShelf;
  renewing: Map<string, Promise<SavedTokens>>;
  sleep?: (ms: number) => Promise<void>;
};

/** What a client calls with: tokens just issued (while connecting), or a connection's kept tokens and its token's refresh token. */
export type Access = { token: string } | { connectionId: string; fallbackRefresh?: string };

type GraphQLAnswer<T> = { data?: T; errors?: { message?: string; extensions?: { code?: string; cost?: { requestedQueryCost?: number; throttleStatus?: { currentlyAvailable?: number; restoreRate?: number } } } }[]; extensions?: unknown };

export class JobberClient {
  private readonly deps: JobberDeps;
  private readonly access: Access;
  private saved: Promise<SavedTokens | null> | null = null;

  constructor(deps: JobberDeps, access: Access) {
    this.deps = deps;
    this.access = access;
  }

  /** A token to call with. `force` asks for a new one after Jobber refused the current one. */
  async token(force = false): Promise<string> {
    const a = this.access;
    if ("token" in a) {
      if (force) throw new AdapterError("unauthorized", RECONNECT);
      return a.token;
    }
    const { deps } = this;
    const id = a.connectionId;
    let saved = await (this.saved ??= deps.tokens.read(id));
    if (!saved) {
      // Nothing in the store (a store that lost it, or a memory store after a restart): the refresh token sealed in
      // the connection token is tried once. It works when the app does not rotate refresh tokens, or has not yet.
      if (!a.fallbackRefresh) throw forgotten();
      saved = { access: "", refresh: a.fallbackRefresh, accessExpiresAt: 0 };
    }
    if (!force && saved.access && saved.accessExpiresAt - REFRESH_EARLY_MS > deps.now()) return saved.access;
    if (force && saved.lastForcedRefreshAt && deps.now() - saved.lastForcedRefreshAt < MIN_FORCED_REFRESH_MS) throw new AdapterError("unauthorized", RECONNECT);
    let running = deps.renewing.get(id);
    if (!running) {
      running = this.renew(id, force, saved).finally(() => deps.renewing.delete(id));
      deps.renewing.set(id, running);
    }
    const next = await running;
    this.saved = Promise.resolve(next);
    return next.access;
  }

  private async renew(id: string, force: boolean, had: SavedTokens): Promise<SavedTokens> {
    const { deps } = this;
    const usable = (t: SavedTokens) => Boolean(t.access) && t.accessExpiresAt - REFRESH_EARLY_MS > deps.now() && (!force || t.access !== had.access);
    for (let waited = 0; ; waited += RENEW_POLL_MS) {
      if (await deps.tokens.claim(id, RENEW_CLAIM_MS)) {
        try {
          const fresh = (await deps.tokens.read(id)) ?? (had.access ? null : had);
          if (!fresh) throw forgotten();
          return usable(fresh) ? fresh : await this.exchange(id, fresh, force);
        } finally {
          await deps.tokens.release(id).catch(() => undefined);
        }
      }
      if (waited >= RENEW_WAIT_MS) throw new AdapterError("upstream_unavailable", "Jobber's access for this connection is being renewed; try again shortly.", 5);
      await (deps.sleep ?? pause)(RENEW_POLL_MS);
      const theirs = await deps.tokens.read(id);
      if (theirs && usable(theirs)) return theirs;
    }
  }

  /** Spends the refresh token. Rotation makes the old one useless at once, so the new pair is written before anything else. */
  private async exchange(id: string, current: SavedTokens, force: boolean): Promise<SavedTokens> {
    const { deps } = this;
    let issued: OAuthTokens;
    try {
      issued = await requestTokens(deps.fetch, deps.app, { refreshToken: current.refresh }, deps.now());
    } catch (e) {
      if (e instanceof JobberError) throw new AdapterError("unauthorized", RECONNECT);
      throw e;
    }
    const next: SavedTokens = { ...issued, ...(force ? { lastForcedRefreshAt: deps.now() } : current.lastForcedRefreshAt ? { lastForcedRefreshAt: current.lastForcedRefreshAt } : {}) };
    // A business that disconnected meanwhile keeps nothing here.
    if (await deps.tokens.ended(id)) throw new AdapterError("unauthorized", "This connection was disconnected.");
    await deps.tokens.write(id, next);
    return next;
  }

  /**
   * One GraphQL operation. Throws JobberError for an error the caller must judge (a GraphQL error that is not
   * throttling, a 4xx), AdapterError for anything the contract can say. A 401 renews the access once.
   */
  async gql<T>(query: string, variables: Record<string, unknown> = {}, retried = false): Promise<T> {
    const { deps } = this;
    const token = await this.token(retried);
    let res: Response;
    try {
      res = await deps.fetch(deps.graphqlUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-jobber-graphql-version": deps.apiVersion, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Jobber did not answer in time.");
    }
    if (res.status === 401 && !retried) return this.gql<T>(query, variables, true);
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Jobber's request limit was reached; try again shortly.", 30);
    if (res.status >= 500 || res.status < 200 || (res.status >= 300 && res.status < 400)) throw new AdapterError("upstream_unavailable", `Jobber answered ${res.status}.`);
    const body = (await bodyOf(res)) as GraphQLAnswer<T> | null;
    if (res.status >= 400) throw new JobberError(res.status, (body?.errors ?? []).map((e) => String(e.message ?? "")));
    const errors = body?.errors ?? [];
    const throttled = errors.find((e) => e.extensions?.code === "THROTTLED");
    if (throttled) {
      const cost = throttled.extensions?.cost;
      const need = (cost?.requestedQueryCost ?? 0) - (cost?.throttleStatus?.currentlyAvailable ?? 0);
      const rate = cost?.throttleStatus?.restoreRate || 500;
      throw new AdapterError("upstream_unavailable", "Jobber's query limit was reached; try again shortly.", Math.max(1, Math.ceil(need / rate)));
    }
    if (errors.length) throw new JobberError(200, errors.map((e) => String(e.message ?? "")));
    if (!body?.data) throw new AdapterError("upstream_unavailable", "Jobber's answer had no data.");
    return body.data;
  }
}

// ---------- the operations this adapter sends (field names from Jobber's GraphQL schema docs; README: Verified) ----------

export type JobberAccount = { id: string; name: string };
export type JobberProduct = {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  defaultUnitCost?: number | null;
  taxable?: boolean | null;
  visible?: boolean | null;
  durationMinutes?: number | null;
  quantityRange?: { quantityEnabled?: boolean | null; minQuantity?: number | null; maxQuantity?: number | null } | null;
};
export type JobberRequest = { id: string; title?: string | null; requestStatus: string; updatedAt?: string | null; quotes?: { nodes: { id: string; quoteStatus: string }[] }; jobs?: { nodes: { id: string }[] } };
type UserErrors = { userErrors?: { message?: string; path?: string[] }[] };

export const Q = {
  account: "query BizPlugAccount { account { id name } }",
  products:
    "query BizPlugServices($after: String) { productOrServices(first: 100, after: $after) { nodes { id name description category defaultUnitCost taxable visible durationMinutes quantityRange { quantityEnabled minQuantity maxQuantity } } pageInfo { hasNextPage endCursor } } }",
  clientsByEmail: "query BizPlugClientByEmail($term: String!) { clients(searchTerm: $term, first: 20) { nodes { id emails { address } } } }",
  clientCreate: "mutation BizPlugClientCreate($input: ClientCreateInput!) { clientCreate(input: $input) { client { id } userErrors { message path } } }",
  clientRequests:
    "query BizPlugClientRequests($clientId: EncodedId!) { requests(filter: { clientId: $clientId }, sort: [{ key: REQUESTED_AT, direction: DESCENDING }], first: 50) { nodes { id title requestStatus } } }",
  requestCreate: "mutation BizPlugRequestCreate($input: RequestCreateInput!) { requestCreate(input: $input) { request { id requestStatus } userErrors { message path } } }",
  request: "query BizPlugRequest($id: EncodedId!) { request(id: $id) { id title requestStatus updatedAt quotes(first: 5) { nodes { id quoteStatus } } jobs(first: 1) { nodes { id } } } }",
  requestArchive: "mutation BizPlugRequestArchive($id: EncodedId!) { requestArchive(requestId: $id) { request { id requestStatus } userErrors { message path } } }",
  appDisconnect: "mutation BizPlugDisconnect { appDisconnect { app { id } userErrors { message path } } }",
};

/** A mutation's userErrors as one JobberError (400: Jobber refused it as written, so certainly made nothing). */
export function refusedBy(payload: UserErrors | null | undefined): JobberError | null {
  const errs = payload?.userErrors ?? [];
  return errs.length ? new JobberError(400, errs.map((e) => String(e.message ?? ""))) : null;
}

/** Up to 500 products and services (5 pages of 100). */
export async function allProducts(c: JobberClient): Promise<JobberProduct[]> {
  const out: JobberProduct[] = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page++) {
    const d: { productOrServices: { nodes: JobberProduct[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await c.gql(Q.products, { after });
    const conn = d.productOrServices;
    if (!conn || !Array.isArray(conn.nodes)) throw new AdapterError("upstream_unavailable", "Jobber's list of products and services was not in the documented form.");
    out.push(...conn.nodes);
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}
