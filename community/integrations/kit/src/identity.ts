/**
 * The `identity/1` contract (DRAFT, contracts/identity-1.md): an agent brings proof about the person it acts for,
 * and the adapter says whether it holds. Three signatures make one chain, each naming the key of the next:
 *
 *   credential    an issuer the business trusts says what is true about the person, and names the person's key
 *   delegation    the person's key lets an agent's key do named things at one plug-in, for a while, up to an amount
 *   presentation  the agent's key signs this one challenge, so nothing it shows can be shown again
 *
 * Everything fails closed: whatever cannot be checked is not verified. Revocation of a credential or a delegation is
 * not checked in this draft; their end times are the only limit (contracts/identity-1.md §9).
 *
 * A person, who carries no such documents, signs in on a page instead (identity-session.ts, contracts/identity-1.md
 * §8): POST /v1/session, the adapter's own page, POST /v1/session/token. Both ways end in the same signed result.
 *
 * BizPlug does not call identity/1 yet.
 */
import { createHash, randomBytes } from "node:crypto";
import { b64u, fromB64u } from "./b64.ts";
import { AdapterError, bad } from "./errors.ts";
import { signJws, thumbprint, verifyJws, type Jwk } from "./jws.ts";
import { createContractApp, json, within, type Handler } from "./app.ts";
import { isoSeconds, publicHttps } from "./stay.ts";
import { getJson, setJson } from "./store.ts";
import { SESSION_MS, cleanProfile, identitySessions, pageOnHosts, readSession, type SessionRefusal, type SessionRequest, type SignedIn } from "./identity-session.ts";
import type { Conn, Kit } from "./kit.ts";

export const CREDENTIAL_TYP = "identity-credential+jwt";
export const DELEGATION_TYP = "identity-delegation+jwt";
export const PRESENTATION_TYP = "identity-presentation+jwt";

/** A claim's name: "age_over_21", "member". Every claim is yes or no. */
export const CLAIM_NAME = /^[a-z][a-z0-9_]{1,63}$/;
/** A tool's name, as a delegation allows it and a challenge asks for it. */
export const ACTION_NAME = /^[a-z][a-z0-9_]{1,63}$/;
export const MAX_CLAIMS = 10;
export const MAX_ISSUERS = 5;
/** How long a challenge waits for its presentation. */
export const CHALLENGE_MS = 5 * 60_000;
/** How long a result may be acted on. */
export const RESULT_MS = 5 * 60_000;
/** The longest a delegation may run, from its `iat` to its `exp`. */
export const MAX_DELEGATION_S = 30 * 24 * 3600;
/** How far another machine's clock may differ. */
const SKEW_S = 60;

export type TrustedIssuer = { iss: string; keys: Jwk[]; claims: string[] };
/** What an identity/1 connection carries: whom this business trusts, and for which claims. */
export type IdentityConnection = { issuers: TrustedIssuer[] };

export type Action = { name: string; amount_minor?: number; currency?: string };
export type Challenge = { request_id: string; audience: string; claims: string[]; action: Action };

export type Refusal =
  | "unknown_challenge"
  | "malformed"
  | "untrusted_issuer"
  | "bad_signature"
  | "expired"
  | "claim_not_proven"
  | "not_delegated"
  | "wrong_audience"
  | "action_not_allowed"
  | "amount_not_allowed";

export type Verified = {
  verified: true;
  /** The same person at the same plug-in always gives the same subject; another plug-in gets another. */
  subject: string;
  issuer: string;
  /** The thumbprint of the agent's key. It says which key asked, not who runs it. */
  agent: string;
  claims: Record<string, true>;
};
export type Outcome = Verified | { verified: false; reason: Refusal };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** What the next signature names to say which document it is about. */
export const hashOf = (jws: string): string => b64u(createHash("sha256").update(jws).digest());

const isKey = (k: unknown): k is Jwk => isObj(k) && k.kty === "OKP" && k.crv === "Ed25519" && typeof k.x === "string" && /^[A-Za-z0-9_-]{43}$/.test(k.x);

/** The issuers a business names when it connects: JSON, or the same as a text typed into a form. */
export function readIssuers(value: unknown): TrustedIssuer[] {
  let list: unknown = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      throw bad("issuers must be JSON: a list of { iss, keys, claims }.");
    }
  }
  if (!Array.isArray(list) || !list.length || list.length > MAX_ISSUERS) throw bad(`issuers must list 1 to ${MAX_ISSUERS} issuers.`);
  const seen = new Set<string>();
  return list.map((i) => {
    if (!isObj(i) || typeof i.iss !== "string" || !publicHttps(i.iss)) throw bad("Each issuer needs iss, its https address.");
    if (seen.has(i.iss)) throw bad("An issuer is listed twice.");
    seen.add(i.iss);
    if (!Array.isArray(i.keys) || !i.keys.length || i.keys.length > 3 || !i.keys.every(isKey)) throw bad("Each issuer needs keys: 1 to 3 Ed25519 public keys (JWK).");
    if (!Array.isArray(i.claims) || !i.claims.length || i.claims.length > MAX_CLAIMS || !i.claims.every((c) => typeof c === "string" && CLAIM_NAME.test(c))) throw bad("Each issuer needs claims: the claim names it is trusted for.");
    // Only the public part is kept, whatever was pasted.
    return { iss: i.iss, keys: (i.keys as Jwk[]).map((k) => ({ kty: k.kty, crv: k.crv, x: k.x, kid: typeof k.kid === "string" ? k.kid : thumbprint(k) })), claims: i.claims as string[] };
  });
}

/** POST /v1/challenge: which request, at which plug-in, needs which claims, to do what. */
export function readChallenge(body: Obj): Challenge {
  if (typeof body.request_id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.request_id)) throw bad("request_id must be 8 to 64 letters, digits, _ or -.");
  if (typeof body.audience !== "string" || body.audience.length > 300 || !publicHttps(body.audience)) throw bad("audience must be the plug-in's https address.");
  const claims = body.claims;
  if (!Array.isArray(claims) || claims.length > MAX_CLAIMS || !claims.every((c) => typeof c === "string" && CLAIM_NAME.test(c))) throw bad(`claims must list at most ${MAX_CLAIMS} claim names.`);
  const a = body.action;
  if (!isObj(a) || typeof a.name !== "string" || !ACTION_NAME.test(a.name)) throw bad("action.name must be the tool's name.");
  const action: Action = { name: a.name };
  if (a.amount_minor !== undefined || a.currency !== undefined) {
    if (!Number.isSafeInteger(a.amount_minor) || (a.amount_minor as number) < 0) throw bad("action.amount_minor must be a whole number, 0 or more.");
    if (typeof a.currency !== "string" || !/^[A-Z]{3}$/.test(a.currency)) throw bad("action.currency must be three capital letters.");
    action.amount_minor = a.amount_minor as number;
    action.currency = a.currency;
  }
  return { request_id: body.request_id, audience: body.audience, claims: [...new Set(claims as string[])], action };
}

/** The payload before its signature is checked: only to find which key to check it with. */
function peek(jws: string): Obj | null {
  try {
    const p = JSON.parse(fromB64u(jws.split(".")[1] ?? "").toString("utf8"));
    return isObj(p) ? p : null;
  } catch {
    return null;
  }
}

type Checked = { ok: true; payload: Obj } | { ok: false; reason: Refusal };

/** A signature by one of `keys`, of the expected kind, so one document can never stand in for another. */
function signedBy(jws: string, keys: Jwk[], typ: string): Checked {
  const v = verifyJws(jws, { keys });
  if (!v.ok) return { ok: false, reason: v.reason === "bad_signature" || v.reason === "unknown_kid" ? "bad_signature" : "malformed" };
  return v.typ === typ ? { ok: true, payload: v.payload } : { ok: false, reason: "malformed" };
}

/** The key a document names for the next signature. */
function namedKey(payload: Obj): Jwk | null {
  const k = isObj(payload.cnf) ? payload.cnf.jwk : null;
  return isKey(k) ? { kty: k.kty, crv: k.crv, x: k.x, kid: thumbprint(k) } : null;
}

/** True when `exp` is ahead and `nbf`, if given, has come. */
function current(p: Obj, nowS: number): boolean {
  if (typeof p.exp !== "number" || p.exp <= nowS - SKEW_S) return false;
  return p.nbf === undefined || (typeof p.nbf === "number" && p.nbf <= nowS + SKEW_S);
}

/**
 * The whole chain against one challenge. Pure: it reads nothing and remembers nothing, so the caller makes sure a
 * nonce is used once. `subjectName` turns who the person is into the name this plug-in knows them by.
 */
export function checkPresentation(input: {
  issuers: TrustedIssuer[];
  challenge: Challenge;
  nonce: string;
  credential: unknown;
  delegation: unknown;
  presentation: unknown;
  now: number;
  subjectName: (issuer: string, sub: string, audience: string) => string;
}): Outcome {
  const no = (reason: Refusal): Outcome => ({ verified: false, reason });
  const { challenge: ch, credential, delegation, presentation } = input;
  const nowS = Math.floor(input.now / 1000);
  if (typeof credential !== "string" || typeof delegation !== "string" || typeof presentation !== "string") return no("malformed");

  // 1. The credential: signed by an issuer this business trusts.
  const claimed = peek(credential);
  const issuer = input.issuers.find((i) => i.iss === claimed?.iss);
  if (!issuer) return no("untrusted_issuer");
  const cred = signedBy(credential, issuer.keys, CREDENTIAL_TYP);
  if (!cred.ok) return no(cred.reason);
  if (!current(cred.payload, nowS)) return no("expired");
  if (typeof cred.payload.sub !== "string" || !cred.payload.sub) return no("malformed");
  const holder = namedKey(cred.payload);
  if (!holder) return no("malformed");

  // 2. The delegation: signed by the person the credential is about, for this credential.
  const del = signedBy(delegation, [holder], DELEGATION_TYP);
  if (!del.ok) return no(del.reason === "bad_signature" ? "not_delegated" : del.reason);
  const d = del.payload;
  if (d.credential_hash !== hashOf(credential)) return no("not_delegated");
  if (!current(d, nowS)) return no("expired");
  if (typeof d.iat !== "number" || d.iat > nowS + SKEW_S || (d.exp as number) - d.iat > MAX_DELEGATION_S) return no("not_delegated");
  if (d.aud !== ch.audience) return no("wrong_audience");
  if (!Array.isArray(d.actions) || !d.actions.includes(ch.action.name)) return no("action_not_allowed");
  if (ch.action.amount_minor !== undefined && ch.action.amount_minor > 0) {
    // No limit written down is no permission to spend.
    const limit = isObj(d.max_amount) ? d.max_amount : null;
    if (!limit || limit.currency !== ch.action.currency || !Number.isSafeInteger(limit.amount_minor) || ch.action.amount_minor > (limit.amount_minor as number)) return no("amount_not_allowed");
  }
  const agent = namedKey(d);
  if (!agent) return no("malformed");

  // 3. The presentation: the agent, now, answering this challenge with these two documents.
  const pres = signedBy(presentation, [agent], PRESENTATION_TYP);
  if (!pres.ok) return no(pres.reason === "bad_signature" ? "not_delegated" : pres.reason);
  const p = pres.payload;
  if (p.nonce !== input.nonce) return no("unknown_challenge");
  if (p.aud !== ch.audience) return no("wrong_audience");
  if (p.delegation_hash !== hashOf(delegation)) return no("not_delegated");
  if (typeof p.iat !== "number" || Math.abs(nowS - p.iat) > CHALLENGE_MS / 1000 + SKEW_S) return no("expired");

  // Only what was asked comes back, and only when the issuer is trusted for it and says yes.
  const has = isObj(cred.payload.claims) ? cred.payload.claims : {};
  const claims: Record<string, true> = {};
  for (const name of ch.claims) {
    if (!issuer.claims.includes(name) || !Object.hasOwn(has, name) || has[name] !== true) return no("claim_not_proven");
    claims[name] = true;
  }
  return { verified: true, subject: input.subjectName(issuer.iss, cred.payload.sub, ch.audience), issuer: issuer.iss, agent: agent.kid!, claims };
}

/** The sign-in page of an adapter (identity/1 §8). `K` is what it keeps for a session, `P` what its page hands over. */
export type IdentitySessionAdapter<T extends object, K = unknown, P = unknown> = {
  /** The hosts the page may be on: the listing's `identity_hosts`. Default: the adapter's own host. */
  hosts?: string[];
  /**
   * POST /v1/session. Answers the page's address for this sign-in, and whatever the adapter needs again (`keep`:
   * sealed in the store until the session ends, never shown). Throw `bad(...)` when this connection cannot prove a
   * claim that is asked. The page itself is the adapter's own (`pages`); when the person is done there it calls
   * `identitySessions(kit).finish(id, proof)` and sends them to the address that answers.
   */
  open: (conn: Conn<T>, request: SessionRequest, session: { id: string; expiresAt: number }) => Promise<{ url: string; keep?: K }>;
  /**
   * POST /v1/session/token. Who signed in, from what the page handed over, asked of the identity provider now; or
   * why not. Called once per session. The kit makes the result: the subject, only the claims and fields asked.
   */
  result: (conn: Conn<T>, request: SessionRequest, keep: K, proof: P) => Promise<SignedIn | { refused: SessionRefusal }>;
};

export type IdentityAdapter<T extends object = IdentityConnection, K = unknown, P = unknown> = {
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  status: (conn: Conn<T>) => Promise<Response>;
  /** The issuers a connection trusts for an agent's proof (§2). Default: the connection's own `issuers`, when it has them. */
  issuers?: (conn: Conn<T>) => TrustedIssuer[];
  /** A page where a person signs in (§8). Leave out when the adapter only checks what agents bring. */
  session?: IdentitySessionAdapter<T, K, P>;
  /** Pages of the adapter's own under base_url, outside /v1: the sign-in page and where the provider sends the person back. */
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  deadlines?: { read: number; write: number };
};

/**
 * identity/1's routes. The kit does the checking itself, so every adapter checks alike: an adapter gives how a
 * business connects, and, for a sign-in page, the page and who signed in on it. BizPlug's signature is required on
 * every call.
 */
export function createIdentityApp<T extends object = IdentityConnection, K = unknown, P = unknown>(kit: Kit<T>, adapter: IdentityAdapter<T, K, P>): Handler {
  const subjectName = (issuer: string, sub: string, audience: string) => kit.secrets.name("identity-subject", issuer, sub, audience);
  const sessions = identitySessions<K, P>(kit);
  const hosts = adapter.session?.hosts ?? [kit.host];

  /** Whom this connection trusts for an agent's proof. None: it has no challenge to give. */
  function trusted(conn: Conn<T>): TrustedIssuer[] {
    const own = (conn as { issuers?: unknown }).issuers;
    const issuers = adapter.issuers ? adapter.issuers(conn) : Array.isArray(own) ? (own as TrustedIssuer[]) : [];
    if (!issuers.length) throw new AdapterError("not_found", "This connection checks no agent's proof.");
    return issuers;
  }

  async function challenge(conn: Conn<T>, body: Obj): Promise<Response> {
    const issuers = trusted(conn);
    const ch = readChallenge(body);
    const unknown = ch.claims.filter((c) => !issuers.some((i) => i.claims.includes(c)));
    if (unknown.length) throw bad(`No trusted issuer can prove ${unknown.join(", ")}.`);
    const nonce = b64u(randomBytes(24));
    await setJson(kit.store, `challenge:${nonce}`, { conn: conn.id, ch }, CHALLENGE_MS);
    return json(200, { nonce, audience: ch.audience, claims: ch.claims, action: ch.action, issuers: issuers.map((i) => i.iss), expires_at: isoSeconds(kit.now() + CHALLENGE_MS) });
  }

  async function verify(conn: Conn<T>, body: Obj): Promise<Response> {
    const issuers = trusted(conn);
    const nonce = typeof body.nonce === "string" && /^[A-Za-z0-9_-]{32}$/.test(body.nonce) ? body.nonce : "";
    const kept = nonce ? await getJson<{ conn: string; ch: Challenge }>(kit.store, `challenge:${nonce}`) : null;
    // One try per challenge, right or wrong: `add` is true for exactly one caller.
    if (!kept || kept.conn !== conn.id || !(await kit.store.add(`tried:${nonce}`, "", CHALLENGE_MS))) return json(200, { verified: false, reason: "unknown_challenge" });
    const outcome = checkPresentation({ issuers, challenge: kept.ch, nonce, credential: body.credential, delegation: body.delegation, presentation: body.presentation, now: kit.now(), subjectName });
    if (!outcome.verified) return json(200, outcome);
    const result = {
      kind: "identity_result",
      contract: "identity/1",
      node_id: kit.cfg.listingId,
      request_id: kept.ch.request_id,
      audience: kept.ch.audience,
      action: kept.ch.action,
      subject: outcome.subject,
      issuer: outcome.issuer,
      agent: outcome.agent,
      claims: outcome.claims,
      verified_at: isoSeconds(kit.now()),
      valid_until: isoSeconds(kit.now() + RESULT_MS),
    };
    return json(200, { verified: true, result, signature: { jws: signJws(result, kit.cfg.signingKey, kit.cfg.publicKey.kid!) } });
  }

  /** §8.1: a page for one sign-in. Only ever on a host the adapter names, so a caller can hold it to its listing. */
  async function session(conn: Conn<T>, body: Obj): Promise<Response> {
    const page = adapter.session;
    if (!page) throw new AdapterError("not_found", "This adapter has no sign-in page.");
    const request = readSession(body, kit.cfg.local);
    const id = sessions.newId();
    const expiresAt = kit.now() + SESSION_MS;
    const made = await page.open(conn, request, { id, expiresAt });
    if (!pageOnHosts(made.url, hosts) && !(kit.cfg.local && made.url.startsWith(`${kit.base}/`))) throw new AdapterError("upstream_unavailable", "The adapter gave no sign-in page on a host of its own.");
    await sessions.put(conn, id, request, made.keep as K, expiresAt);
    return json(200, { id, url: made.url, expires_at: isoSeconds(expiresAt) });
  }

  /** §8.3: the one-time code for a signed result. One try per code, right or wrong. */
  async function sessionToken(conn: Conn<T>, body: Obj): Promise<Response> {
    const page = adapter.session;
    if (!page) throw new AdapterError("not_found", "This adapter has no sign-in page.");
    const no = (reason: SessionRefusal) => json(200, { verified: false, reason });
    const got = await sessions.redeem(conn, body.code);
    if (!got) return no("unknown_session");
    const who = await page.result(conn, got.request, got.keep, got.proof);
    if ("refused" in who) return no(who.refused);
    if (typeof who.issuer !== "string" || !who.issuer || who.issuer.length > 300 || /[\u0000-\u001f]/.test(who.issuer) || typeof who.sub !== "string" || !who.sub) return no("malformed");
    // Only what was asked comes back, and a claim only when the provider says yes.
    const has = isObj(who.claims) ? who.claims : {};
    const claims: Record<string, true> = {};
    for (const name of got.request.claims) {
      if (!Object.hasOwn(has, name) || has[name] !== true) return no("claim_not_proven");
      claims[name] = true;
    }
    const result = {
      kind: "identity_result",
      contract: "identity/1",
      node_id: kit.cfg.listingId,
      request_id: got.request.request_id,
      audience: got.request.audience,
      subject: subjectName(who.issuer, who.sub, got.request.audience),
      issuer: who.issuer,
      claims,
      profile: cleanProfile(who.profile, got.request.profile),
      verified_at: isoSeconds(kit.now()),
      valid_until: isoSeconds(kit.now() + RESULT_MS),
    };
    return json(200, { verified: true, result, signature: { jws: signJws(result, kit.cfg.signingKey, kit.cfg.publicKey.kid!) } });
  }

  return createContractApp<T>(kit, {
    contract: "identity/1",
    signed: ["/v1/"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    deadlines: adapter.deadlines,
    route(conn, m, path, _url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/challenge" && m === "POST") return within(d.read, challenge(conn, body));
      if (path === "/v1/verify" && m === "POST") return within(d.read, verify(conn, body));
      if (path === "/v1/session" && m === "POST") return within(d.write, session(conn, body));
      if (path === "/v1/session/token" && m === "POST") return within(d.write, sessionToken(conn, body));
      return null;
    },
  });
}
