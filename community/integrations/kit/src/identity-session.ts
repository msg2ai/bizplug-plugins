/**
 * identity/1's sign-in page (DRAFT, contracts/identity-1.md §8): a person proves who they are on a page behind the
 * adapter, never in a chat, and BizPlug exchanges a one-time code for a signed result.
 *
 *   POST /v1/session        which request, at which plug-in, asks for which claims and which profile fields; the
 *                           answer is a page's address on a host the listing names (`identity_hosts`)
 *   the page                the adapter's own, with the person's identity provider behind it; when the person is done
 *                           it sends them back to `return_url` with a one-time code (`identitySessions().finish`)
 *   POST /v1/session/token  the code, once, for a signed result with `profile`
 *
 * Profile information is a fixed list (PROFILE_FIELDS), asked field by field. A field that was not asked, that the
 * person refused or that does not read as its kind is absent from the result. Nothing else about a person is ever
 * passed on: no birth date, no document number, no photo.
 *
 * A session and its code are kept sealed in the store, for minutes. BizPlug does not call identity/1 yet.
 */
import { randomBytes } from "node:crypto";
import { b64u } from "./b64.ts";
import { bad } from "./errors.ts";
import { plain } from "./app.ts";
import { publicHttps } from "./stay.ts";
import type { Conn, Kit } from "./kit.ts";

/** What can be asked about a person, and nothing else. */
export const PROFILE_FIELDS = ["name", "email", "phone", "address", "locale"] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];
export const ADDRESS_PARTS = ["line1", "line2", "city", "region", "postal_code", "country"] as const;
export type Profile = {
  name?: { given?: string; family?: string };
  email?: string;
  email_verified?: boolean;
  /** E.164: "+14255551212". */
  phone?: string;
  phone_verified?: boolean;
  address?: Partial<Record<(typeof ADDRESS_PARTS)[number], string>>;
  /** A language tag: "pt-PT". */
  locale?: string;
};

/** How long a sign-in page waits for the person. */
export const SESSION_MS = 10 * 60_000;
/** How long the one-time code waits for POST /v1/session/token after the person is sent back. */
export const SESSION_CODE_MS = 2 * 60_000;
/** A session's id and its one-time code: 24 random bytes each. */
export const SESSION_ID = /^[A-Za-z0-9_-]{32}$/;
const CLAIM = /^[a-z][a-z0-9_]{1,63}$/;
const MAX_CLAIMS = 10;
const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@<>"'`\\]{1,64}@[^\s@<>"'`\\]{1,255}\.[^\s@<>"'`\\.]{2,63}$/;
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,4}$/;

/** POST /v1/session: what BizPlug asks a person to prove and to share. */
export type SessionRequest = {
  request_id: string;
  /** The plug-in's https address. */
  audience: string;
  /** Yes-or-no claims that must be proven. */
  claims: string[];
  /** The profile fields asked. A field not listed here is never in the result. */
  profile: ProfileField[];
  /** Where the page sends the person afterwards, signed in or not. */
  return_url: string;
};

export type SessionRefusal =
  | "unknown_session"
  | "provider_refused"
  | "malformed"
  | "untrusted_issuer"
  | "bad_signature"
  | "wrong_audience"
  | "expired"
  | "wrong_session"
  | "claim_not_proven";
export const SESSION_REFUSALS: readonly SessionRefusal[] = ["unknown_session", "provider_refused", "malformed", "untrusted_issuer", "bad_signature", "wrong_audience", "expired", "wrong_session", "claim_not_proven"];

/** Who signed in, as the adapter learned it from the identity provider. The kit turns it into the result. */
export type SignedIn = {
  /** Who vouches for this person: the identity provider's own address or name. */
  issuer: string;
  /** The provider's own id for the person. It never leaves the adapter: the result's `subject` is derived from it. */
  sub: string;
  /** What the provider says is true. Only the claims asked are read, and only `true` proves one. */
  claims?: Record<string, unknown>;
  /** What the provider holds and the person shared, in the result's own shape. Only the fields asked are read. */
  profile?: unknown;
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const localHttp = (v: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(v);

export function readSession(body: Obj, local = false): SessionRequest {
  if (typeof body.request_id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.request_id)) throw bad("request_id must be 8 to 64 letters, digits, _ or -.");
  if (typeof body.audience !== "string" || body.audience.length > 300 || !publicHttps(body.audience)) throw bad("audience must be the plug-in's https address.");
  const claims = body.claims ?? [];
  if (!Array.isArray(claims) || claims.length > MAX_CLAIMS || !claims.every((c) => typeof c === "string" && CLAIM.test(c))) throw bad(`claims must list at most ${MAX_CLAIMS} claim names.`);
  const profile = body.profile ?? [];
  if (!Array.isArray(profile) || !profile.every((f) => (PROFILE_FIELDS as readonly unknown[]).includes(f))) throw bad(`profile must list fields from: ${PROFILE_FIELDS.join(", ")}.`);
  const back = typeof body.return_url === "string" ? body.return_url : "";
  if (!publicHttps(back) && !(local && localHttp(back))) throw bad("return_url must be an https address.");
  // The page adds `code` or `error` to it: neither may be there already.
  const q = new URL(back).searchParams;
  if (q.has("code") || q.has("error")) throw bad("return_url must not carry code or error.");
  return { request_id: body.request_id, audience: body.audience, claims: [...new Set(claims as string[])], profile: PROFILE_FIELDS.filter((f) => profile.includes(f)), return_url: back };
}

/**
 * The profile a result carries: only the fields asked, each read as its kind and cut to its length. Whatever else
 * `raw` holds is dropped, and a value that does not read is left out. Only `true` is verified.
 */
export function cleanProfile(raw: unknown, asked: readonly ProfileField[]): Profile {
  const r = isObj(raw) ? raw : {};
  const out: Profile = {};
  if (asked.includes("name") && isObj(r.name)) {
    const given = plain(r.name.given, 100);
    const family = plain(r.name.family, 100);
    if (given || family) out.name = { ...(given ? { given } : {}), ...(family ? { family } : {}) };
  }
  if (asked.includes("email") && typeof r.email === "string" && r.email.length <= 254 && EMAIL.test(r.email)) {
    out.email = r.email;
    out.email_verified = r.email_verified === true;
  }
  if (asked.includes("phone") && typeof r.phone === "string" && r.phone.length <= 40) {
    // "+1 (425) 555-1212" is the same number as "+14255551212". An extension is not part of E.164: left out.
    const digits = r.phone.replace(/[\s().-]/g, "");
    if (E164.test(digits)) {
      out.phone = digits;
      out.phone_verified = r.phone_verified === true;
    }
  }
  if (asked.includes("address") && isObj(r.address)) {
    const a: Record<string, string> = {};
    for (const part of ADDRESS_PARTS) {
      const text = plain(r.address[part], part === "postal_code" ? 20 : part === "country" ? 60 : 200);
      if (text) a[part] = text;
    }
    if (Object.keys(a).length) out.address = a;
  }
  if (asked.includes("locale") && typeof r.locale === "string") {
    const tag = r.locale.trim().replace(/_/g, "-");
    if (tag.length <= 35 && LOCALE.test(tag)) out.locale = tag;
  }
  return out;
}

/** True when `url` is an https address on one of `hosts`: the listing's `identity_hosts`, for a caller; the adapter's own, for the kit. */
export function pageOnHosts(url: unknown, hosts: readonly string[]): boolean {
  const u = publicHttps(url);
  return Boolean(u) && hosts.some((h) => h.toLowerCase() === u!.hostname.toLowerCase());
}

type Kept<K> = { conn: string; request: SessionRequest; keep: K; until: number };

/**
 * What the store remembers about sign-in pages, for the kit's routes and for the adapter's own page. Every entry is
 * sealed, is filed under a name only this adapter can make, and ends by itself.
 */
export function identitySessions<K = unknown, P = unknown>(kit: Pick<Kit<object>, "store" | "secrets" | "now">) {
  const name = (kind: string, id: string) => `identity-${kind}:${kit.secrets.name("identity-session", kind, id)}`;

  async function read<V>(key: string): Promise<V | null> {
    const text = await kit.secrets.get(key);
    if (text === null) return null;
    try {
      return JSON.parse(text) as V;
    } catch {
      return null;
    }
  }

  /** The session with its return address changed for the person's way back. */
  function back(request: SessionRequest, add: Record<string, string>): string {
    const u = new URL(request.return_url);
    for (const [k, v] of Object.entries(add)) u.searchParams.set(k, v);
    return u.toString();
  }

  /** The session a page was opened for, or null: no such session, its time is up, or the person was already sent back. */
  async function get(id: string): Promise<{ request: SessionRequest; keep: K; connectionId: string; until: number } | null> {
    if (!SESSION_ID.test(id)) return null;
    const kept = await read<Kept<K>>(name("page", id));
    if (!kept || kept.until <= kit.now() || (await kit.store.get(name("left", id))) !== null) return null;
    return { request: kept.request, keep: kept.keep, connectionId: kept.conn, until: kept.until };
  }

  return {
    newId: () => b64u(randomBytes(24)),

    /** Keeps a session until `until` (ms). `keep` is whatever the adapter needs again: sealed, never shown. */
    async put(conn: Conn<object>, id: string, request: SessionRequest, keep: K, until: number): Promise<void> {
      await kit.secrets.set(name("page", id), JSON.stringify({ conn: conn.id, request, keep, until } satisfies Kept<K>), Math.max(until - kit.now(), 1));
    },

    get,

    /**
     * The person is done on the page. `proof` is what the adapter needs to say who it was at POST /v1/session/token
     * (sealed, kept for SESSION_CODE_MS). Answers the address to send the person to, with a one-time code, or null
     * when there is no such session or the person was already sent back: one session, one code.
     */
    async finish(id: string, proof: P): Promise<string | null> {
      const s = await get(id);
      if (!s || !(await kit.store.add(name("left", id), "", SESSION_MS))) return null;
      const code = b64u(randomBytes(24));
      await kit.secrets.set(name("code", code), JSON.stringify({ conn: s.connectionId, request: s.request, keep: s.keep, proof }), SESSION_CODE_MS);
      await kit.store.delete(name("page", id));
      return back(s.request, { code });
    },

    /** The person gave up, or the provider said no. Answers the address to send them to (`error=access_denied`), or null. */
    async cancel(id: string): Promise<string | null> {
      const s = await get(id);
      if (!s || !(await kit.store.add(name("left", id), "", SESSION_MS))) return null;
      await kit.store.delete(name("page", id));
      return back(s.request, { error: "access_denied" });
    },

    /** What a one-time code stands for, for the connection it was made for. One try, right or wrong; then it is gone. */
    async redeem(conn: Conn<object>, code: unknown): Promise<{ request: SessionRequest; keep: K; proof: P } | null> {
      if (typeof code !== "string" || !SESSION_ID.test(code)) return null;
      const kept = await read<{ conn: string; request: SessionRequest; keep: K; proof: P }>(name("code", code));
      // `add` is true for exactly one caller, on any instance that shares the store.
      if (!kept || kept.conn !== conn.id || !(await kit.store.add(name("used", code), "", SESSION_CODE_MS))) return null;
      await kit.store.delete(name("code", code));
      return { request: kept.request, keep: kept.keep, proof: kept.proof };
    },
  };
}

export type IdentitySessions<K = unknown, P = unknown> = ReturnType<typeof identitySessions<K, P>>;
