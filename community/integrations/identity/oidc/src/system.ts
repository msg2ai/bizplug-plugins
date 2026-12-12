/**
 * OpenID Connect, as much of it as one sign-in needs, and nothing that keeps anything: every function here asks the
 * provider or checks what it answered. node:crypto only.
 *
 *   discover       the provider's configuration, from `<issuer>/.well-known/openid-configuration` (Discovery 1.0 §4)
 *   authorizeUrl   where the person signs in: authorization code flow with PKCE (RFC 7636, S256), state and nonce
 *   exchange       the provider's code for an ID token, with the client's secret (Core 1.0 §3.1.3.1)
 *   keysOf         the provider's key set (`jwks_uri`)
 *   checkIdToken   Core 1.0 §3.1.3.7: signature against that key set, iss, aud, azp, exp, iat, nonce
 *   userinfo       the claims a provider gives at its UserInfo endpoint instead of in the ID token (§5.3, §5.4)
 *   profileOf      the standard claims (§5.1) as identity/1's fixed profile fields
 *
 * Every address here comes from outside: the issuer from a business, the rest from the issuer's own document. Each
 * must be https on a public host name with no port, user or password; no redirect is followed; an answer is read for
 * 5 seconds and 256 KB at most. A host name is not resolved here: a deployment that can reach private addresses must
 * stop that at its own network.
 *
 * Read on 11 December 2026: OpenID Connect Core 1.0 and Discovery 1.0 (openid.net/specs), RFC 6749 §2.3.1, RFC 7636,
 * RFC 7518 §3 and RFC 9207.
 */
import { constants, createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { AdapterError, b64u, bad, fromB64u, publicHttps, type FetchLike, type ProfileField, type SessionRefusal } from "../../../kit/src/index.ts";

const READ_MS = 5_000;
const MAX_BYTES = 256 * 1024;
const MAX_URL = 1000;
const SKEW_S = 60;
/** An ID token is used the moment it is issued: one older than this is not this sign-in's. */
const MAX_AGE_S = 10 * 60;
/** The signatures read. Never `none`, and never a MAC made with the client's secret. */
export const ALGS = ["RS256", "PS256", "ES256", "EdDSA"] as const;
type Alg = (typeof ALGS)[number];

export type Deps = { fetch: FetchLike; local: boolean };
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** A provider, as its own document describes it. Nothing here is a secret. */
export type Provider = {
  issuer: string;
  authorize: string;
  token: string;
  jwks: string;
  userinfo?: string;
  /** The scopes it says it supports, when it says. */
  scopes?: string[];
  /** The ID token signatures it uses that this adapter reads. */
  algs: string[];
  /** How the client's secret is sent to the token endpoint. */
  auth: "basic" | "post";
  /** It names itself in the answer to the sign-in (RFC 9207). */
  iss: boolean;
};

/** An address from outside. On a developer's machine also http on localhost, to try a provider that runs there. */
export function outside(v: unknown, local: boolean): URL | null {
  const u = publicHttps(v, MAX_URL);
  if (u || !local || typeof v !== "string" || v.length > MAX_URL) return u;
  try {
    const l = new URL(v);
    return l.protocol === "http:" && (l.hostname === "localhost" || l.hostname === "127.0.0.1") && !l.username && !l.password ? l : null;
  } catch {
    return null;
  }
}

async function capped(res: Response, who: string): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      seen += value.byteLength;
      if (seen > MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new AdapterError("upstream_unavailable", `${who}'s answer was too large.`);
      }
      parts.push(value);
    }
    if (done) return Buffer.concat(parts).toString("utf8");
  }
}

/** One request to an address from outside. Never a redirect followed: a secret must not travel to another address. */
async function ask(deps: Deps, url: string, init: { method: string; headers: Record<string, string>; body?: string }, who: string): Promise<{ status: number; type: string; json: unknown }> {
  if (!outside(url, deps.local)) throw new AdapterError("upstream_unavailable", `${who} has no https address.`);
  try {
    const res = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(READ_MS), redirect: "manual" });
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => undefined);
      throw new AdapterError("upstream_unavailable", `${who} answered with a redirect, which is not followed.`);
    }
    const text = await capped(res, who);
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, type: (res.headers.get("content-type") ?? "").toLowerCase(), json };
  } catch (e) {
    if (e instanceof AdapterError) throw e;
    // Never the error's text: it may carry what was sent.
    throw new AdapterError("upstream_unavailable", `${who} did not answer.`);
  }
}

const oneSlashLess = (s: string) => s.replace(/\/$/, "");

/**
 * The provider's configuration. `issuer` is what the business typed; the document must name the same issuer
 * (Discovery §4.3), a closing slash more or less apart: then the document's own spelling is the issuer, as its ID
 * tokens will spell it. Throws 400 when the document cannot be used, 503 when the provider does not answer.
 */
export async function discover(deps: Deps, issuer: string): Promise<Provider> {
  const typed = issuer.trim();
  const u = outside(typed, deps.local);
  if (!u || u.search || u.hash) throw bad("issuer must be your identity provider's https address, with nothing after its path.");
  const r = await ask(deps, `${typed.replace(/\/+$/, "")}/.well-known/openid-configuration`, { method: "GET", headers: { accept: "application/json" } }, "The identity provider");
  const d = r.json;
  if (r.status !== 200 || !isObj(d)) throw bad("No OpenID Connect configuration was found at that issuer address.");
  if (typeof d.issuer !== "string" || oneSlashLess(d.issuer) !== oneSlashLess(typed)) throw bad("The configuration found there names another issuer. Give the issuer exactly as your identity provider states it.");
  const address = (name: string, required: boolean): string | undefined => {
    const v = d[name];
    if (v === undefined && !required) return undefined;
    const a = outside(v, deps.local);
    if (!a || a.hash) throw bad(`The identity provider's ${name} is not an https address.`);
    return v as string;
  };
  const list = (name: string): string[] | undefined => (Array.isArray(d[name]) ? (d[name] as unknown[]).filter((x): x is string => typeof x === "string" && x.length <= 100).slice(0, 200) : undefined);
  const authorize = address("authorization_endpoint", true)!;
  const token = address("token_endpoint", true)!;
  const jwks = address("jwks_uri", true)!;
  const userinfo = address("userinfo_endpoint", false);
  if (!(list("response_types_supported") ?? []).includes("code")) throw bad("This identity provider does not offer the authorization code flow.");
  const pkce = list("code_challenge_methods_supported");
  if (pkce && !pkce.includes("S256")) throw bad("This identity provider does not take PKCE with S256.");
  const methods = list("token_endpoint_auth_methods_supported") ?? ["client_secret_basic"];
  const auth = methods.includes("client_secret_basic") ? "basic" : methods.includes("client_secret_post") ? "post" : null;
  if (!auth) throw bad("This identity provider takes no client secret at its token endpoint (client_secret_basic or client_secret_post).");
  const algs = (list("id_token_signing_alg_values_supported") ?? ["RS256"]).filter((a) => (ALGS as readonly string[]).includes(a));
  if (!algs.length) throw bad(`This identity provider signs ID tokens with none of ${ALGS.join(", ")}.`);
  const scopes = list("scopes_supported");
  return { issuer: d.issuer, authorize, token, jwks, ...(userinfo ? { userinfo } : {}), ...(scopes ? { scopes } : {}), algs, auth, iss: d.authorization_response_iss_parameter_supported === true };
}

/** The scopes that ask for the profile fields wanted (Core §5.4), and `openid`. One the provider says it lacks is not asked. */
export function scopesFor(fields: readonly ProfileField[], supported?: string[]): string[] {
  const want = new Set<string>(["openid"]);
  for (const f of fields) want.add(f === "name" || f === "locale" ? "profile" : f);
  return [...want].filter((s) => s === "openid" || !supported || supported.includes(s));
}

/** PKCE (RFC 7636 §4.2): the challenge sent with the sign-in for a verifier kept until the code is exchanged. */
export const challengeOf = (verifier: string) => b64u(createHash("sha256").update(verifier, "ascii").digest());

/** Where the person signs in. Whatever the provider's own address already carries is kept. */
export function authorizeUrl(p: Provider, a: { clientId: string; redirectUri: string; scopes: string[]; state: string; nonce: string; verifier: string }): string {
  const u = new URL(p.authorize);
  const q = { response_type: "code", client_id: a.clientId, redirect_uri: a.redirectUri, scope: a.scopes.join(" "), state: a.state, nonce: a.nonce, code_challenge: challengeOf(a.verifier), code_challenge_method: "S256" };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

/** RFC 6749 §2.3.1: an id and a secret are form-encoded before they become a Basic user name and password. */
const formEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%20/g, "+");

/**
 * The provider's code for its tokens. The secret goes to the token endpoint the provider's document named, and
 * nowhere else. A code the provider will not take (used, expired, another client's) is `provider_refused`.
 */
export async function exchange(deps: Deps, p: Provider, a: { clientId: string; clientSecret: string; code: string; redirectUri: string; verifier: string }): Promise<{ idToken: string; accessToken?: string } | { refused: SessionRefusal }> {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: a.code, redirect_uri: a.redirectUri, code_verifier: a.verifier });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (p.auth === "basic") headers.authorization = `Basic ${Buffer.from(`${formEncode(a.clientId)}:${formEncode(a.clientSecret)}`).toString("base64")}`;
  else {
    form.set("client_id", a.clientId);
    form.set("client_secret", a.clientSecret);
  }
  const r = await ask(deps, p.token, { method: "POST", headers, body: form.toString() }, "The identity provider");
  if (r.status === 400 || r.status === 401 || r.status === 403) return { refused: "provider_refused" };
  if (r.status !== 200) throw new AdapterError("upstream_unavailable", "The identity provider could not answer.");
  const t = r.json;
  if (!isObj(t) || typeof t.id_token !== "string") return { refused: "malformed" };
  const bearer = typeof t.token_type === "string" && t.token_type.toLowerCase() === "bearer" && typeof t.access_token === "string" && t.access_token.length <= 8192;
  return { idToken: t.id_token, ...(bearer ? { accessToken: t.access_token as string } : {}) };
}

/** The provider's key set, read now: a key it changed an hour ago is the one a token is checked with. */
export async function keysOf(deps: Deps, p: Provider): Promise<Obj[]> {
  const r = await ask(deps, p.jwks, { method: "GET", headers: { accept: "application/json" } }, "The identity provider");
  if (r.status !== 200 || !isObj(r.json) || !Array.isArray(r.json.keys)) throw new AdapterError("upstream_unavailable", "The identity provider's keys could not be read.");
  return r.json.keys.filter(isObj).slice(0, 50);
}

/** A public key for `alg` from a JWK of the kind that algorithm needs, or null. Never a private or a symmetric key. */
function keyFor(jwk: Obj, alg: Alg): KeyObject | null {
  const text = (...names: string[]) => names.every((n) => typeof jwk[n] === "string");
  try {
    if (alg === "RS256" || alg === "PS256") {
      if (jwk.kty !== "RSA" || !text("n", "e")) return null;
      const key = createPublicKey({ key: { kty: "RSA", n: jwk.n as string, e: jwk.e as string }, format: "jwk" });
      // RFC 7518 §3.3, §3.5: 2048 bits or more.
      return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : null;
    }
    if (alg === "ES256") return jwk.kty === "EC" && jwk.crv === "P-256" && text("x", "y") ? createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string }, format: "jwk" }) : null;
    return jwk.kty === "OKP" && jwk.crv === "Ed25519" && text("x") ? createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x as string }, format: "jwk" }) : null;
  } catch {
    return null;
  }
}

function signedBy(alg: Alg, data: Buffer, key: KeyObject, sig: Buffer): boolean {
  try {
    if (alg === "RS256") return verify("sha256", data, key, sig);
    if (alg === "PS256") return verify("sha256", data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig);
    // RFC 7518 §3.4: R and S, 32 bytes each, not DER.
    if (alg === "ES256") return sig.length === 64 && verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig);
    return verify(null, data, key, sig);
  } catch {
    return false;
  }
}

export type IdTokenCheck = { ok: true; claims: Obj } | { ok: false; reason: SessionRefusal };

/**
 * Core §3.1.3.7, for a token from the token endpoint. Pure: `keys` is the provider's key set, `now` in ms.
 * The signature is checked although the token came over TLS from the provider itself.
 */
export function checkIdToken(jwt: unknown, keys: Obj[], o: { issuer: string; clientId: string; nonce: string; now: number; algs: string[] }): IdTokenCheck {
  const no = (reason: SessionRefusal): IdTokenCheck => ({ ok: false, reason });
  // Three parts: an encrypted token (five) is not read.
  const parts = typeof jwt === "string" && jwt.length <= 16_384 ? jwt.split(".") : [];
  if (parts.length !== 3) return no("malformed");
  let header: unknown;
  let c: unknown;
  try {
    header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
    c = JSON.parse(fromB64u(parts[1]).toString("utf8"));
  } catch {
    return no("malformed");
  }
  if (!isObj(header) || !isObj(c)) return no("malformed");
  const alg = header.alg as Alg;
  // `none`, a MAC, or anything the provider did not say it signs with: not the issuer's signature.
  if (!(ALGS as readonly unknown[]).includes(alg) || !o.algs.includes(alg)) return no("bad_signature");
  const kid = header.kid;
  if (kid !== undefined && typeof kid !== "string") return no("malformed");
  const fitting = keys.filter((k) => (k.use === undefined || k.use === "sig") && (k.alg === undefined || k.alg === alg) && (kid === undefined || k.kid === kid)).map((k) => keyFor(k, alg)).filter((k): k is KeyObject => k !== null);
  // Core §10.1: with several keys the token must say which.
  if (!fitting.length || (kid === undefined && fitting.length !== 1)) return no("bad_signature");
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = fromB64u(parts[2]);
  if (!fitting.some((k) => signedBy(alg, data, k, sig))) return no("bad_signature");

  const nowS = Math.floor(o.now / 1000);
  if (c.iss !== o.issuer) return no("untrusted_issuer");
  const aud = typeof c.aud === "string" ? [c.aud] : Array.isArray(c.aud) ? c.aud : [];
  // This client, and no audience beside it that it does not know: none is known beside itself.
  if (!aud.includes(o.clientId) || aud.length !== 1 || (c.azp !== undefined && c.azp !== o.clientId)) return no("wrong_audience");
  if (typeof c.exp !== "number" || typeof c.iat !== "number") return no("malformed");
  if (c.exp <= nowS - SKEW_S || c.iat > nowS + SKEW_S || c.iat < nowS - MAX_AGE_S - SKEW_S) return no("expired");
  if (c.nbf !== undefined && (typeof c.nbf !== "number" || c.nbf > nowS + SKEW_S)) return no("expired");
  if (typeof c.nonce !== "string" || c.nonce !== o.nonce) return no("wrong_session");
  if (typeof c.sub !== "string" || !c.sub || c.sub.length > 255) return no("malformed");
  return { ok: true, claims: c };
}

/**
 * What the UserInfo endpoint says about the person the ID token is for (Core §5.3). {} when it gives nothing that can
 * be used: no JSON object, a signed or encrypted answer, or one about somebody else (§5.3.2: `sub` must be the ID
 * token's). The sign-in then goes on with what the ID token holds.
 */
export async function userinfo(deps: Deps, p: Provider, accessToken: string, sub: string): Promise<Obj> {
  if (!p.userinfo) return {};
  try {
    const r = await ask(deps, p.userinfo, { method: "GET", headers: { accept: "application/json", authorization: `Bearer ${accessToken}` } }, "The identity provider");
    return r.status === 200 && r.type.startsWith("application/json") && isObj(r.json) && r.json.sub === sub ? r.json : {};
  } catch {
    return {};
  }
}

/**
 * The standard claims (Core §5.1) as identity/1's profile fields. Only these are read: a birth date, a picture or
 * anything else the provider sends is never copied. A provider that holds one `name` and no given or family name
 * gives no name here: it is not split by guessing.
 */
export function profileOf(c: Obj): Obj {
  const a = isObj(c.address) ? c.address : null;
  const lines = a && typeof a.street_address === "string" ? a.street_address.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  return {
    name: { given: c.given_name, family: c.family_name },
    email: c.email,
    email_verified: c.email_verified,
    phone: c.phone_number,
    phone_verified: c.phone_number_verified,
    ...(a ? { address: { line1: lines[0], line2: lines.slice(1).join(", "), city: a.locality, region: a.region, postal_code: a.postal_code, country: a.country } } : {}),
    locale: c.locale,
  };
}
