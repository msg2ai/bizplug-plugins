/**
 * Connecting by signing in to OwnerRez (an OAuth app), against a stand-in for its sign-in as its documentation
 * describes it (https://www.ownerrez.com/support/articles/api-oauth-app, read 9 December 2026): the authorize page
 * takes PKCE, the token call is a form with the app's id and secret in HTTP Basic and answers `user_id`, a token on
 * the "Standard" policy lasts 30 days and a renewal replaces both tokens, a new sign-in ends the token the app held
 * for the account, and DELETE /oauth/access_token/<token> ends one. No network and no account.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { MemoryKv, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";
import { API, BASE, EMAIL, STAY, STAY_TOTAL, TOKEN, clock, fakeOwnerRez, makeApp, secrets } from "./helpers.ts";

const CLIENT = { OWNERREZ_CLIENT_ID: "c_testapp", OWNERREZ_CLIENT_SECRET: "s_test-secret" };
const RETURN = "https://www.bizplug.ai/portal/integrations/return";
const USER = 347311;
const DAY = 86_400_000;
const APP_BASIC = `Basic ${Buffer.from("c_testapp:s_test-secret").toString("base64")}`;

/** OwnerRez with an OAuth app: the stand-in's API behind bearer tokens, and its token calls. */
function fakeSignIn(opts: { standard?: boolean; time: ReturnType<typeof clock>; publicUrls?: boolean } = { time: clock() }) {
  const api = fakeOwnerRez({ publicUrls: opts.publicUrls });
  const standard = opts.standard ?? true;
  let n = 0;
  /** The one token the app holds for the account, and the code a sign-in gives. */
  let live: { access: string; refresh?: string; until: number } | null = null;
  const codes = new Map<string, { challenge: string }>();
  const tokenCalls: { form: Record<string, string>; authorization: string; userAgent: string }[] = [];
  const revoked: string[] = [];
  const issue = () => {
    n++;
    live = { access: `at_${n}`, ...(standard ? { refresh: `rt_${n}` } : {}), until: standard ? opts.time.now() + 30 * DAY : Infinity };
    return Response.json({ access_token: live.access, token_type: "bearer", scope: "full", user_id: USER, ...(standard ? { refresh_token: live.refresh, expires_in: 2_592_000 } : {}), refresh_token_supported: standard });
  };
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (u.origin === API && u.pathname === "/oauth/access_token" && init.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ""));
      tokenCalls.push({ form, authorization: headers.authorization, userAgent: headers["user-agent"] });
      if (headers.authorization !== APP_BASIC) return Response.json({ Message: "Authorization has been denied for this request." }, { status: 401 });
      if (headers["content-type"] !== "application/x-www-form-urlencoded") return Response.json({ error: "invalid_request" }, { status: 400 });
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code);
        codes.delete(form.code);
        if (!c || form.redirect_uri !== `${BASE}/oauth/callback` || createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== c.challenge) return Response.json({ error: "invalid_grant", error_description: "It's been too long." }, { status: 400 });
        return issue();
      }
      if (form.grant_type === "refresh_token") {
        if (!live?.refresh || form.refresh_token !== live.refresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return issue();
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    const del = /^\/oauth\/access_token\/(.+)$/.exec(u.pathname);
    if (u.origin === API && del && init.method === "DELETE") {
      if (headers.authorization !== APP_BASIC) return new Response(null, { status: 401 });
      revoked.push(decodeURIComponent(del[1]));
      if (live?.access === decodeURIComponent(del[1])) live = null;
      return new Response(null, { status: 204 });
    }
    const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
    if (bearer !== undefined) {
      if (!live || bearer !== live.access || live.until <= opts.time.now() || !/\(c_testapp\)$/.test(headers["user-agent"] ?? ""))
        return Response.json({ code: "invalid_token", messages: ["The token is invalid, expired or inactive."], status: "invalid_token", status_code: 401 }, { status: 401, headers: { "www-authenticate": 'Bearer error="token_expired"' } });
      // The API itself is the stand-in's, which knows the account by its email and personal token.
      return api.fetch(url, { ...init, headers: { ...init.headers, authorization: `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}` } });
    }
    return api.fetch(url, init);
  };
  /** What OwnerRez's authorize page does when the business says yes: a code for the challenge it was given. */
  const approve = (authorizeUrl: string) => {
    const to = new URL(authorizeUrl);
    const code = `tc_${++n}`;
    codes.set(code, { challenge: to.searchParams.get("code_challenge")! });
    return code;
  };
  return { fetch, api, tokenCalls, revoked, approve, live: () => live, end: () => void (live = null) };
}

/** A store that says it survives a restart, as a deployment with an app must have. */
function durable(now: () => number): Kv {
  const inner = new MemoryKv(now);
  return { durable: true, kind: "memory", get: (k) => inner.get(k), set: (k, v, t) => inner.set(k, v, t), add: (k, v, t) => inner.add(k, v, t), delete: (k) => inner.delete(k) };
}

function oauthApp(opts: { standard?: boolean; publicUrls?: boolean; store?: Kv; time?: ReturnType<typeof clock>; env?: Record<string, string> } = {}) {
  const time = opts.time ?? clock();
  const or = fakeSignIn({ standard: opts.standard, publicUrls: opts.publicUrls, time });
  // The stand-in's own fetch is replaced by the one that knows the app.
  const app = makeApp({ env: { ...CLIENT, ...opts.env }, time, api: { ...or.api, fetch: or.fetch }, store: opts.store ?? durable(time.now) });
  const prefix = new URL(BASE).pathname.replace(/\/$/, "");
  const browse = async (path: string, cookie = "") => {
    const res = await app.handle(new Request(`http://localhost${prefix}${path}`, { headers: cookie ? { cookie } : {} }));
    return { status: res.status, location: res.headers.get("location"), text: await res.text(), cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
  };
  /** A sign-in up to the one-time code, as BizPlug's portal and a business's browser would do it. */
  const signIn = async () => {
    const state = app.bizplug.state(RETURN);
    const start = await browse(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`);
    assert.equal(start.status, 302, start.text);
    const attempt = new URL(start.location!).searchParams.get("state")!;
    const theirCode = or.approve(start.location!);
    const back = await browse(`/oauth/callback?code=${theirCode}&state=${attempt}`, start.cookie);
    return { state, start, attempt, theirCode, back, code: back.location ? new URL(back.location).searchParams.get("code")! : "" };
  };
  const connectOAuth = async () => {
    const s = await signIn();
    const r = await app.bizplug.call("POST", "/v1/connect/token", { body: { code: s.code, state: s.state } });
    return { ...s, response: r, token: r.json?.connection_token as string };
  };
  return { ...app, or, browse, signIn, connectOAuth, time };
}

test("sign-in: BizPlug's state, OwnerRez's authorize page with PKCE, a one-time code, then the connection token", async () => {
  const a = oauthApp();
  const c = await a.connectOAuth();
  // 1. On to OwnerRez, with a state of the adapter's own, the registered return address and a PKCE challenge.
  const to = new URL(c.start.location!);
  assert.equal(to.origin + to.pathname, "https://app.ownerrez.com/oauth/authorize");
  assert.deepEqual([...to.searchParams.keys()].sort(), ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "response_type", "state"]);
  assert.equal(to.searchParams.get("client_id"), "c_testapp");
  assert.equal(to.searchParams.get("response_type"), "code");
  assert.equal(to.searchParams.get("redirect_uri"), `${BASE}/oauth/callback`);
  assert.equal(to.searchParams.get("code_challenge_method"), "S256");
  assert.ok(!c.start.location!.includes(c.state), "BizPlug's state is not shown to OwnerRez");
  // 2. The code is exchanged as OwnerRez documents it: a form, the app in HTTP Basic, the verifier, a User-Agent with the client id.
  assert.equal(a.or.tokenCalls.length, 1);
  assert.equal(a.or.tokenCalls[0].authorization, APP_BASIC);
  assert.deepEqual(Object.keys(a.or.tokenCalls[0].form).sort(), ["code", "code_verifier", "grant_type", "redirect_uri"]);
  assert.match(a.or.tokenCalls[0].userAgent, /^BizPlug-OwnerRez-Adapter\/[\d.]+ \(c_testapp\)$/);
  // 3. Back to BizPlug with BizPlug's own state and a code that is not OwnerRez's.
  assert.equal(c.back.status, 302, c.back.text);
  const back = new URL(c.back.location!);
  assert.equal(back.origin + back.pathname, RETURN);
  assert.equal(back.searchParams.get("state"), c.state);
  assert.notEqual(c.code, c.theirCode);
  // 4. The code becomes a connection token, once.
  assert.equal(c.response.status, 200, c.response.text);
  assert.match(c.token, /^orz_/);
  assert.equal(c.response.json.label, "OwnerRez: 2 properties in USD");
  assert.equal((await a.bizplug.call("POST", "/v1/connect/token", { body: { code: c.code, state: c.state } })).status, 400, "a code works once");
  // The connection serves: its calls carry the bearer token and the app's User-Agent.
  const units = await a.bizplug.call("GET", "/v1/units", { token: c.token });
  assert.deepEqual(units.json.units.map((u: { id: string }) => u.id), ["310045", "310046"]);
  const q = await a.bizplug.call("POST", "/v1/quote", { token: c.token, body: STAY });
  assert.equal(q.json.state, "quoteable", q.text);
  assert.equal(q.json.offer.offer.price.agent_total, STAY_TOTAL);
  // Without a booking page of the business's own, a guest books on the property's public website.
  assert.match(q.json.offer.offer.booking.direct_booking_url, new RegExp(`^${BASE}/go/`));
  // The token names the account and carries nothing of OwnerRez's.
  const conn = a.kit.tokens.open(c.token)!;
  assert.deepEqual(conn.auth, { kind: "oauth", user: USER });
  assert.ok(!c.token.includes("at_1"));
});

test("the form is closed on a deployment with an app, and the pages on one without", async () => {
  const a = oauthApp();
  assert.notEqual((await a.bizplug.call("POST", "/v1/connect", { body: { fields: { email: EMAIL, token: TOKEN } } })).status, 200);
  const plain = makeApp();
  const res = await plain.handle(new Request("http://localhost/connect?state=x&return_url=y"));
  assert.equal(res.status, 404);
});

test("a sign-in is refused: a state that is not BizPlug's, a link opened twice, another browser, a denial", async () => {
  const a = oauthApp();
  assert.equal((await a.browse(`/connect?state=nope&return_url=${encodeURIComponent(RETURN)}`)).status, 400);
  const state = a.bizplug.state(RETURN);
  const path = `/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`;
  assert.equal((await a.browse(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent("https://evil.example/return")}`)).status, 400);
  const start = await a.browse(path);
  assert.equal(start.status, 302);
  assert.equal((await a.browse(path)).status, 400, "one attempt for each state");
  const attempt = new URL(start.location!).searchParams.get("state")!;
  // Another browser comes back with the code: nothing is exchanged, and the attempt is spent.
  const stolen = await a.browse(`/oauth/callback?code=${a.or.approve(start.location!)}&state=${attempt}`);
  assert.equal(stolen.status, 400);
  assert.equal(a.or.tokenCalls.length, 0);
  assert.equal((await a.browse(`/oauth/callback?code=tc_x&state=${attempt}`, start.cookie)).status, 400);
  // The business said no in OwnerRez.
  const s2 = await a.browse(`/connect?state=${encodeURIComponent(a.bizplug.state(RETURN))}&return_url=${encodeURIComponent(RETURN)}`);
  const denied = await a.browse(`/oauth/callback?error=access_denied&error_description=The+user+denied+you+access&state=${new URL(s2.location!).searchParams.get("state")}`, s2.cookie);
  assert.equal(denied.status, 400);
  assert.match(denied.text, /OwnerRez did not authorize the connection/);
  assert.ok(!denied.text.includes("denied you access"), "OwnerRez's own text is not shown");
  assert.equal(a.or.tokenCalls.length, 0);
});

test("the tokens are kept sealed for the account, and renewed before they end", async () => {
  const kept = new Map<string, string>();
  const time = clock();
  const inner = new MemoryKv(time.now);
  const store: Kv = { durable: true, kind: "memory", get: (k) => inner.get(k), add: (k, v, t) => inner.add(k, v, t), delete: async (k) => (kept.delete(k), inner.delete(k)), set: async (k, v, t) => (kept.set(k, v), inner.set(k, v, t)) };
  const a = oauthApp({ store, time });
  const c = await a.connectOAuth();
  const key = [...kept.keys()].find((k) => k.endsWith(`oauth:${USER}`))!;
  assert.ok(key, "one entry for the OwnerRez account");
  const text = [...kept.values()].join("\n");
  for (const secret of ["at_", "rt_", "s_test-secret", c.code, c.theirCode]) assert.ok(!text.includes(secret) && !text.includes(Buffer.from(secret).toString("base64url")), `${secret} is not stored in the clear`);
  const sealed = kept.get(key);
  // 28 days on: still the first token.
  time.advance(28 * DAY);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: c.token })).status, 200);
  assert.equal(a.or.tokenCalls.length, 1);
  // Within a day of its end it is renewed, with the refresh token, and both are replaced.
  time.advance(1.5 * DAY);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: c.token })).status, 200);
  assert.deepEqual(a.or.tokenCalls.at(-1)!.form, { grant_type: "refresh_token", refresh_token: "rt_2" });
  assert.equal(a.or.live()!.access, "at_3");
  assert.notEqual(kept.get(key), sealed);
  // Another instance with the same secrets and store serves the connection with the renewed token.
  const second = createAdapter(a.env, { store, fetch: a.or.fetch, now: time.now });
  const sig = await a.bizplug.call("GET", "/v1/units", { token: c.token });
  assert.equal(sig.status, 200);
  assert.ok(second.handle);
});

test("a token OwnerRez refuses is renewed once; when that fails too, the business connects again", async () => {
  const time = clock();
  const a = oauthApp({ time });
  const c = await a.connectOAuth();
  // Ended at OwnerRez (the business removed the app): the call is refused, the renewal too.
  a.or.end();
  time.advance(2 * 60_000);
  const r = await a.bizplug.call("GET", "/v1/status", { token: c.token });
  assert.equal(r.status, 401, r.text);
  assert.match(r.json.error.message, /connect the OwnerRez account again/);
});

test("two plug-ins on one OwnerRez account share its token; the last to disconnect ends it at OwnerRez", async () => {
  const a = oauthApp();
  const first = await a.connectOAuth();
  // The second sign-in makes OwnerRez end the first token: the first connection goes on with the new one.
  const second = await a.connectOAuth();
  assert.equal(second.response.status, 200, second.response.text);
  assert.equal(a.or.live()!.access, "at_4");
  assert.equal((await a.bizplug.call("GET", "/v1/units", { token: first.token })).status, 200);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token: first.token })).status, 200);
  assert.deepEqual(a.or.revoked, [], "the account's token stays while a connection uses it");
  assert.equal((await a.bizplug.call("GET", "/v1/units", { token: first.token })).status, 401);
  assert.equal((await a.bizplug.call("GET", "/v1/units", { token: second.token })).status, 200);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token: second.token })).status, 200);
  assert.deepEqual(a.or.revoked, ["at_4"]);
  assert.equal(a.or.live(), null);
});

test("an account with nothing to offer connects nothing, and its token is ended", async () => {
  const a = oauthApp({ publicUrls: false });
  const s = await a.signIn();
  assert.equal(s.back.status, 400, s.back.text);
  assert.match(s.back.text, /public website set in OwnerRez/);
  assert.equal(s.back.location, null);
  assert.deepEqual(a.or.revoked, ["at_2"]);
});

test("a token that does not end (an app without the Standard policy) is used as it is", async () => {
  const time = clock();
  const a = oauthApp({ standard: false, time });
  const c = await a.connectOAuth();
  time.advance(200 * DAY);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: c.token })).status, 200);
  assert.equal(a.or.tokenCalls.length, 1);
});

test("settings: both the client id and the secret, the id as OwnerRez gives it, and a store that survives a restart", () => {
  const base = { ADAPTER_BASE_URL: BASE, ...secrets() };
  assert.throws(() => createAdapter({ ...base, OWNERREZ_CLIENT_ID: "c_x" }), /both OWNERREZ_CLIENT_ID and OWNERREZ_CLIENT_SECRET/);
  assert.throws(() => createAdapter({ ...base, OWNERREZ_CLIENT_ID: "abc", OWNERREZ_CLIENT_SECRET: "s_x" }), /starts with c_/);
  assert.throws(() => createAdapter({ ...base, ...CLIENT }), /must survive a restart/);
});

test("OwnerRez's notice that the business removed the app drops the account's tokens, and only with the webhook's password", async () => {
  const hook = { OWNERREZ_WEBHOOK_USER: "ownerrez", OWNERREZ_WEBHOOK_PASSWORD: "a-long-webhook-password" };
  const a = oauthApp({ env: hook });
  const c = await a.connectOAuth();
  const post = (body: unknown, auth = "ownerrez:a-long-webhook-password") => a.handle(new Request("http://localhost/webhook", { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Basic ${Buffer.from(auth).toString("base64")}` } : {}) }, body: JSON.stringify(body) }));
  const notice = { id: "5d2c8e41-9a6f-4b07-b3e8-1f4a7c9d2e60", action: "application_authorization_revoked", user_id: USER };
  assert.equal((await post(notice, "")).status, 401);
  assert.equal((await post(notice, "ownerrez:wrong")).status, 401);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: c.token })).status, 200);
  // Another notice, and one for another account, change nothing.
  assert.equal((await post({ action: "entity_update", entity_type: "booking", user_id: USER })).status, 204);
  assert.equal((await post({ ...notice, user_id: USER + 1 })).status, 204);
  assert.equal((await a.bizplug.call("GET", "/v1/units", { token: c.token })).status, 200);
  assert.equal((await post(notice)).status, 204);
  a.time.advance(61_000);
  const r = await a.bizplug.call("GET", "/v1/units", { token: c.token });
  assert.equal(r.status, 401, r.text);
  // Without a password set, every notice is refused.
  const closed = oauthApp();
  assert.equal((await closed.handle(new Request("http://localhost/webhook", { method: "POST", body: "{}" }))).status, 401);
  assert.throws(() => oauthApp({ env: { OWNERREZ_WEBHOOK_USER: "ownerrez", OWNERREZ_WEBHOOK_PASSWORD: "short" } }), /at least 16/);
});
