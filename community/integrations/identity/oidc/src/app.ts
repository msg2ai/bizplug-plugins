/**
 * The identity/1 adapter for any identity provider that speaks OpenID Connect (DRAFT contract: the kit's
 * contracts/identity-1.md, §8). A person signs in at the business's own provider, on that provider's page, and the
 * plug-in is told who it was, with the profile fields it asked for.
 *
 *   connect   the business gives its provider's issuer address, and the id and secret of a client it made there
 *   session   a page on this adapter that forwards the person to the provider (authorization code flow, PKCE, state
 *             and nonce), and takes them back when the provider is done
 *   token     BizPlug's one-time code for a signed result: the provider's code is exchanged now, the ID token is
 *             checked against the provider's keys, and the standard claims become the profile fields that were asked
 *
 * Nothing needs a database. The client's secret travels sealed in the connection token and is used at the token
 * call only. For the minutes a sign-in takes, the store holds, sealed: the provider's addresses, the state, the nonce
 * and the PKCE verifier, then the provider's code. Nothing about the person is stored at any time: who they are is
 * asked of the provider when BizPlug asks, and is in the answer only.
 *
 * BizPlug does not call identity/1 yet.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { AdapterError, CLAIM_NAME, MAX_CLAIMS, b64u, bad, createIdentityApp, createKit, identitySessions, json, loadKitConfig, page, type AdapterModule, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { authorizeUrl, checkIdToken, discover, exchange, keysOf, profileOf, scopesFor, userinfo, type Deps as Outside, type Provider } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  /** The provider's issuer, as its own document spells it. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Yes-or-no claims this business trusts its provider for (`member`): a claim of that name that is `true`. */
  claims: string[];
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** What a session keeps until the person is back: where the provider is, and what ties its answer to this sign-in. */
type Keep = { p: Provider; clientId: string; scopes: string[]; state: string; nonce: string; verifier: string };
/** What the page hands over: the provider's own one-time code. */
type Proof = { code: string };

export const CALLBACK_PATH = "/callback";
const VSCHAR = /^[\x20-\x7e]+$/;
const MAX_CODE = 2000;
const GONE = "This sign-in page has expired. Go back to where you started and try again.";

export function createAdapter(env: Env = process.env, deps: Deps = {}) {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const cfg = loadKitConfig(env, { id: "oidc", tokenPrefix: "oid" });
  const kit = createKit<Connection>(cfg, deps);
  const outside: Outside = { fetch: kit.fetch, local: cfg.local };
  const sessions = identitySessions<Keep, Proof>(kit);
  const redirectUri = `${kit.base}${CALLBACK_PATH}`;
  const cookiePath = cfg.baseUrl.pathname.replace(/\/$/, "") || "/";
  const label = (issuer: string) => `OpenID Connect: ${new URL(issuer).hostname}`;
  const random = () => b64u(randomBytes(32));

  /** identity/1 §2 (`fields`): the provider answers with a configuration that can be used before a token is made. */
  async function connect(body: Record<string, unknown>) {
    const f = (body.fields ?? {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const clientId = text(f.client_id);
    const clientSecret = text(f.client_secret);
    if (!clientId || clientId.length > 200 || !VSCHAR.test(clientId)) throw bad("client_id is required: the id of the client you made at your identity provider.");
    if (!clientSecret || clientSecret.length > 500 || !VSCHAR.test(clientSecret)) throw bad("client_secret is required: that client's secret.");
    const claims = [...new Set(text(f.claims).split(/[\s,]+/).filter(Boolean))];
    if (claims.length > MAX_CLAIMS || !claims.every((c) => CLAIM_NAME.test(c))) throw bad(`claims must be at most ${MAX_CLAIMS} claim names, such as member.`);
    const p = await discover(outside, text(f.issuer));
    return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), issuer: p.issuer, clientId, clientSecret, claims }), label: label(p.issuer) });
  }

  async function status(conn: Connected) {
    const p = await discover(outside, conn.issuer).catch((e) => {
      throw e instanceof AdapterError && e.code === "invalid_request" ? new AdapterError("upstream_unavailable", "The identity provider's configuration no longer reads as it did; connect it again.") : e;
    });
    if (p.issuer !== conn.issuer) throw new AdapterError("upstream_unavailable", "The identity provider now names another issuer; connect it again.");
    return json(200, { ok: true, label: label(conn.issuer), billing: { state: "free" } });
  }

  /** §8.1: the provider is asked where it is now, and everything this sign-in needs again is kept sealed. */
  async function open(conn: Connected, request: { claims: string[]; profile: Parameters<typeof scopesFor>[0] }, session: { id: string }) {
    const unknown = request.claims.filter((c) => !conn.claims.includes(c));
    if (unknown.length) throw bad(`This connection's identity provider is not trusted for ${unknown.join(", ")}.`);
    const p = await discover(outside, conn.issuer);
    if (p.issuer !== conn.issuer) throw new AdapterError("upstream_unavailable", "The identity provider now names another issuer; connect it again.");
    // The provider's whole list of scopes is not needed again: only the ones this sign-in asks for.
    const { scopes: supported, ...where } = p;
    const keep: Keep = { p: where, clientId: conn.clientId, scopes: scopesFor(request.profile, supported), state: random(), nonce: random(), verifier: random() };
    return { url: `${kit.base}/session/${session.id}`, keep };
  }

  /** §8.3: who signed in, asked of the provider now with the code it gave. */
  async function result(conn: Connected, _request: unknown, keep: Keep, proof: Proof) {
    const got = await exchange(outside, keep.p, { clientId: conn.clientId, clientSecret: conn.clientSecret, code: proof.code, redirectUri, verifier: keep.verifier });
    if ("refused" in got) return got;
    const checked = checkIdToken(got.idToken, await keysOf(outside, keep.p), { issuer: keep.p.issuer, clientId: conn.clientId, nonce: keep.nonce, now: kit.now(), algs: keep.p.algs });
    if (!checked.ok) return { refused: checked.reason };
    const sub = checked.claims.sub as string;
    // The ID token's word wins over the UserInfo endpoint's: it is the one that is signed.
    const claims = { ...(got.accessToken ? await userinfo(outside, keep.p, got.accessToken, sub) : {}), ...checked.claims };
    return {
      issuer: keep.p.issuer,
      // The person as this client knows them: the kit makes the subject from it and the plug-in's address, so another
      // business, with another client or another plug-in, gets another subject for the same person.
      sub: `${conn.clientId}\n${sub}`,
      claims: Object.fromEntries(conn.claims.map((c) => [c, claims[c] === true])),
      profile: profileOf(claims),
    };
  }

  const forward = (to: string | null, headers: Record<string, string> = {}) =>
    to ? new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers } }) : page(404, GONE);
  /** A cookie only the browser that opened the page holds: the provider's answer is taken from that browser alone. */
  const cookieName = (id: string) => `bp_signin_${id.slice(0, 8)}`;
  const cookieValue = (id: string) => kit.secrets.name("identity-browser", id);
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  /** The two pages a person's browser opens here. Neither shows anything: each forwards. */
  async function pages(req: Request, url: URL, path: string): Promise<Response | null> {
    const start = /^\/session\/([A-Za-z0-9_-]{32})$/.exec(path);
    if (start) {
      const s = await sessions.get(start[1]);
      if (!s) return page(404, GONE);
      const { keep } = s;
      const to = authorizeUrl(keep.p, { clientId: keep.clientId, redirectUri, scopes: keep.scopes, state: `${start[1]}.${keep.state}`, nonce: keep.nonce, verifier: keep.verifier });
      return forward(to, { "set-cookie": `${cookieName(start[1])}=${cookieValue(start[1])}; Max-Age=600; Path=${cookiePath}; HttpOnly; SameSite=Lax${cfg.local ? "" : "; Secure"}` });
    }
    if (path !== CALLBACK_PATH) return null;
    const q = url.searchParams;
    const m = /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/.exec(q.get("state") ?? "");
    if (!m) return page(400, "This is not a sign-in that was started here.");
    const s = await sessions.get(m[1]);
    if (!s) return page(404, GONE);
    const cookies = (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim());
    if (!same(m[2], s.keep.state) || !cookies.includes(`${cookieName(m[1])}=${cookieValue(m[1])}`)) return page(400, "This sign-in was not started in this browser. Go back to where you started and try again.");
    // RFC 9207: an answer that names another provider, or names none where this one always does, is not this one's.
    const iss = q.get("iss");
    const code = q.get("code") ?? "";
    if ((iss !== null && iss !== s.keep.p.issuer) || (iss === null && s.keep.p.iss) || q.has("error") || !code || code.length > MAX_CODE) return forward(await sessions.cancel(m[1]));
    return forward(await sessions.finish(m[1], { code }));
  }

  const handle = createIdentityApp<Connection, Keep, Proof>(kit, { connect, status, session: { open, result }, pages });
  return { handle, cfg, kit, contract: "identity/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "oidc", create: (env, deps) => createAdapter(env, deps) };
