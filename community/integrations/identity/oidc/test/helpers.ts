/**
 * A stand-in for an OpenID Connect provider, answering `fetch` as OpenID Connect Core 1.0 and Discovery 1.0 describe
 * (discovery, token, key set, UserInfo), with `authorize` playing the person at the provider's own page; and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no provider: `npm test` and
 * `npm run demo` run on this. It is nobody's real provider: every name and address here is made up.
 *
 * As a strict provider would: it takes a code once, checks the client's secret, the redirect address and the PKCE
 * verifier, signs ID tokens with RS256, and gives the profile claims at its UserInfo endpoint (Core §5.4), or in the
 * ID token when `claimsIn` says so. `tamper` makes it answer wrongly, to see what the adapter refuses.
 */
import { constants, createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://oidc.adapter.example";
export const ISSUER = "https://id.example.org/realms/main";
export const CLIENT = { id: "bizplug-acme", secret: "s3cret +/:%&=! value" };
/** The connect fields the demo and the tests use. */
export const FIELDS = { issuer: ISSUER, client_id: CLIENT.id, client_secret: CLIENT.secret, claims: "member" };

const b64u = (v: Buffer | string) => Buffer.from(v).toString("base64url");
const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
/** Made once: an RSA key takes a moment. */
const providerKey = rsa();
/** A key the provider used before and still publishes. */
const oldKey = rsa();
export const strangerKey = rsa();
const jwkOf = (key: KeyObject, kid: string, alg?: string) => ({ ...(key.export({ format: "jwk" }) as Record<string, string>), d: undefined, p: undefined, q: undefined, dp: undefined, dq: undefined, qi: undefined, kid, use: "sig", alg });

/** What the stand-in holds about its people. More than identity/1 ever passes on. */
export const PEOPLE: Record<string, Record<string, unknown>> = {
  ana: {
    sub: "u-8841", name: "Ana Li", given_name: "Ana", family_name: "Li", locale: "pt_PT", birthdate: "1990-04-02", picture: "https://id.example.org/p/8841.jpg", gender: "female",
    email: "ana@example.org", email_verified: true, phone_number: "+1 (425) 555-0100", phone_number_verified: false,
    address: { formatted: "1 Mill Lane\nFlat 2\nPorto", street_address: "1 Mill Lane\r\nFlat 2", locality: "Porto", region: "Norte", postal_code: "4000-001", country: "Portugal" },
    member: true,
  },
  bo: { sub: "u-0007", name: "Bo", email: "bo@example.org", email_verified: false, member: false },
};
const SCOPE_CLAIMS: Record<string, string[]> = { profile: ["name", "given_name", "family_name", "locale", "birthdate", "picture", "gender"], email: ["email", "email_verified"], phone: ["phone_number", "phone_number_verified"], address: ["address"] };

export type Tamper = {
  /** Replace claims of the ID token (a value of undefined removes one). */
  claims?: Record<string, unknown>;
  /** Sign with another key, or name another key, or another algorithm ("none", "HS256", "ES256", "PS256"). */
  key?: KeyObject;
  kid?: string | null;
  alg?: string;
  /** Answer the token call with this status, or with this body. */
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
  /** What the UserInfo endpoint says the subject is. */
  userinfoSub?: string;
};
export type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

export function fakeProvider(opts: { now?: () => number; issuer?: string; claimsIn?: "userinfo" | "id_token"; auth?: string[]; iss?: boolean; doc?: (d: Record<string, unknown>) => Record<string, unknown>; on?: (c: Call) => Response | undefined } = {}) {
  const now = opts.now ?? Date.now;
  const issuer = opts.issuer ?? ISSUER;
  const root = issuer.replace(/\/$/, "");
  const at = { discovery: `${root}/.well-known/openid-configuration`, authorize: `${root}/authorize`, token: `${root}/token`, jwks: `${root}/keys`, userinfo: "https://api.id.example.org/userinfo" };
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const calls: Call[] = [];
  const codes = new Map<string, { who: string; scopes: string[]; nonce: string; challenge: string; redirect: string; client: string }>();
  const access = new Map<string, { who: string; scopes: string[] }>();
  const state: { tamper: Tamper; redirects: string[] } = { tamper: {}, redirects: [`${BASE}/callback`] };
  const respond = (body: unknown, status = 200, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });

  const doc = () => {
    const d: Record<string, unknown> = {
      issuer, authorization_endpoint: at.authorize, token_endpoint: at.token, jwks_uri: at.jwks, userinfo_endpoint: at.userinfo,
      response_types_supported: ["code", "id_token", "id_token token"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256", "ES256", "PS256"],
      scopes_supported: ["openid", "profile", "email", "phone", "address"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: opts.auth ?? ["client_secret_basic", "client_secret_post"], ...(opts.iss ? { authorization_response_iss_parameter_supported: true } : {}),
    };
    return opts.doc ? opts.doc(d) : d;
  };

  function idToken(c: { who: string; scopes: string[]; nonce: string; client: string }): string {
    const t = state.tamper;
    const person = PEOPLE[c.who];
    const iat = Math.floor(now() / 1000);
    const shared = opts.claimsIn === "id_token" ? Object.fromEntries(c.scopes.flatMap((s) => SCOPE_CLAIMS[s] ?? []).filter((k) => k in person).map((k) => [k, person[k]])) : {};
    const payload = { iss: issuer, sub: person.sub, aud: c.client, exp: iat + 300, iat, nonce: c.nonce, member: person.member, ...shared, ...t.claims };
    const alg = t.alg ?? "RS256";
    const key = t.key ?? (alg === "ES256" ? ec : providerKey);
    const kid = t.kid === null ? undefined : (t.kid ?? (alg === "ES256" ? "ec-1" : "rsa-1"));
    const head = b64u(JSON.stringify({ alg, typ: "JWT", ...(kid ? { kid } : {}) }));
    const body = b64u(JSON.stringify(payload));
    const data = Buffer.from(`${head}.${body}`);
    const sig =
      alg === "none" ? "" : alg === "HS256" ? b64u(createHmac("sha256", CLIENT.secret).update(data).digest())
      : alg === "ES256" ? b64u(sign("sha256", data, { key, dsaEncoding: "ieee-p1363" }))
      : alg === "PS256" ? b64u(sign("sha256", data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }))
      : b64u(sign("sha256", data, key));
    return `${head}.${body}.${sig}`;
  }

  /** The client the token call says it is: Basic (form-encoded first, RFC 6749 §2.3.1) or in the body. */
  function clientOf(c: Call, form: URLSearchParams): { id: string; secret: string; how: string } | null {
    const basic = /^Basic (.+)$/.exec(c.headers.authorization ?? "");
    if (basic) {
      const [id, secret] = Buffer.from(basic[1], "base64").toString("utf8").split(":").map((p) => decodeURIComponent(p.replace(/\+/g, " ")));
      return { id, secret, how: "client_secret_basic" };
    }
    return form.has("client_id") ? { id: form.get("client_id")!, secret: form.get("client_secret") ?? "", how: "client_secret_post" } : null;
  }

  const fetch: FetchLike = async (url, init) => {
    const call: Call = { url, method: init.method, headers: Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])), body: init.body };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    const t = state.tamper;
    if (url === at.discovery && init.method === "GET") return respond(doc());
    if (url === at.jwks && init.method === "GET") return respond({ keys: [jwkOf(oldKey, "rsa-0"), jwkOf(providerKey, "rsa-1"), { ...jwkOf(ec, "ec-1", "ES256") }, { kty: "oct", k: "c2VjcmV0", kid: "mac-1" }] });
    if (url === at.token && init.method === "POST") {
      if (t.tokenStatus) return respond({ error: "server_error" }, t.tokenStatus);
      const form = new URLSearchParams(init.body ?? "");
      const client = clientOf(call, form);
      const allowed = opts.auth ?? ["client_secret_basic", "client_secret_post"];
      if (!client || client.id !== CLIENT.id || client.secret !== CLIENT.secret || !allowed.includes(client.how)) return respond({ error: "invalid_client" }, 401);
      const code = codes.get(form.get("code") ?? "");
      // A code is taken once (Core §3.1.3.2), for the client and the redirect address it was given to, with its verifier.
      codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      if (form.get("grant_type") !== "authorization_code" || !code || code.client !== client.id || code.redirect !== form.get("redirect_uri") || b64u(createHash("sha256").update(verifier).digest()) !== code.challenge) return respond({ error: "invalid_grant" }, 400);
      const token = `at_${randomBytes(12).toString("base64url")}`;
      access.set(token, { who: code.who, scopes: code.scopes });
      return respond(t.tokenBody ?? { access_token: token, token_type: "Bearer", expires_in: 300, scope: code.scopes.join(" "), id_token: idToken(code) });
    }
    if (url === at.userinfo && init.method === "GET") {
      const a = access.get(/^Bearer (.+)$/.exec(call.headers.authorization ?? "")?.[1] ?? "");
      if (!a) return respond({ error: "invalid_token" }, 401);
      const person = PEOPLE[a.who];
      return respond({ sub: t.userinfoSub ?? person.sub, ...Object.fromEntries(a.scopes.flatMap((s) => SCOPE_CLAIMS[s] ?? []).filter((k) => k in person).map((k) => [k, person[k]])) });
    }
    return new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } });
  };

  /**
   * The person at the provider's page: `who` signs in and agrees, except to the scopes in `refuse`; or says no
   * (`deny`). `to` is the address the adapter sent their browser to. Answers where the provider sends them back.
   */
  function authorize(to: string, who: string, o: { refuse?: string[]; deny?: boolean; iss?: string } = {}): string {
    const u = new URL(to);
    const q = u.searchParams;
    const redirect = q.get("redirect_uri") ?? "";
    if (u.origin + u.pathname !== at.authorize || q.get("client_id") !== CLIENT.id || !state.redirects.includes(redirect)) throw new Error("The provider shows an error page: unknown client or redirect address.");
    const back = new URL(redirect);
    if (q.get("state")) back.searchParams.set("state", q.get("state")!);
    if (opts.iss || o.iss) back.searchParams.set("iss", o.iss ?? issuer);
    const scopes = (q.get("scope") ?? "").split(" ").filter(Boolean);
    if (o.deny || q.get("response_type") !== "code" || !scopes.includes("openid") || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || !q.get("nonce")) {
      back.searchParams.set("error", o.deny ? "access_denied" : "invalid_request");
      return back.toString();
    }
    const code = `code_${randomBytes(12).toString("base64url")}`;
    codes.set(code, { who, scopes: scopes.filter((s) => !(o.refuse ?? []).includes(s)), nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirect, client: CLIENT.id });
    back.searchParams.set("code", code);
    return back.toString();
  }

  /** The calls made so far to an address that ends with `part`. */
  const to = (part: string) => calls.filter((c) => c.url.endsWith(part));
  /** The provider no longer takes this code of its own: it expired, or was used. */
  const forget = (code: string) => codes.delete(code);
  return { fetch, authorize, forget, calls, to, at, state, issuer };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** A store that remembers everything written to it, to see what the adapter keeps. */
export function watched(inner: Kv) {
  const written: string[] = [];
  const store: Kv = { durable: inner.durable, kind: inner.kind, get: (k) => inner.get(k), delete: (k) => inner.delete(k), set: (k, v, t) => (written.push(k, v), inner.set(k, v, t)), add: (k, v, t) => (written.push(k, v), inner.add(k, v, t)) };
  return { store, written };
}

export const AUDIENCE = "https://mcp.bizplug.ai/plugin/car-rental/acme";
export const RETURN = "https://www.bizplug.ai/oauth/return?state=bp1";

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; provider?: Omit<NonNullable<Parameters<typeof fakeProvider>[0]>, "now">; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = fakeProvider({ ...opts.provider, now: time.now });
  const { store, written } = watched(new MemoryKv(time.now));
  const trusted = createCaller({ baseUrl: BASE, listing: "oidc", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now, contract: "identity/1" });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  const open = (token: string, over: Record<string, unknown> = {}) => bizplug.call("POST", "/v1/session", { token, body: { request_id: "bpreq_0001abcd", audience: AUDIENCE, claims: [], profile: ["name", "email"], return_url: RETURN, ...over } });
  /** A person's browser: a GET with its cookies, nothing signed, no redirect followed. */
  const browse = (url: string, cookie = "") => made.handle(new Request(url, { headers: cookie ? { cookie } : {} }));
  const exchange = (token: string, code: unknown) => bizplug.call("POST", "/v1/session/token", { token, body: { code } });

  /**
   * One person's way through a sign-in, as their browser goes: the adapter's page, the provider, the adapter again,
   * and back to BizPlug with a code. Answers every step, so a test can look at any of them.
   */
  async function walk(token: string, who = "ana", o: { session?: Record<string, unknown>; at?: Parameters<ReturnType<typeof fakeProvider>["authorize"]>[2] } = {}) {
    const opened = await open(token, o.session);
    if (opened.status !== 200) throw new Error(`session answered ${opened.status}: ${opened.text}`);
    const page = await browse(opened.json.url);
    const authorizeAt = page.headers.get("location") ?? "";
    const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0];
    const callback = system.authorize(authorizeAt, who, o.at);
    const back = await browse(callback, cookie);
    const returned = new URL(back.headers.get("location") ?? "https://none.example/");
    return { opened: opened.json as { id: string; url: string; expires_at: string }, page, authorizeAt, cookie, callback, back, returned, code: returned.searchParams.get("code") };
  }
  /** The whole sign-in, to BizPlug's answer. */
  async function signIn(token: string, who = "ana", o: Parameters<typeof walk>[2] = {}) {
    const w = await walk(token, who, o);
    return { ...w, answer: (await exchange(token, w.code)).json };
  }
  return { ...made, env, system, store, written, time, bizplug, connect, open, browse, exchange, walk, signIn };
}
