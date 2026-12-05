/** Connecting a Jobber account by OAuth (stay/1 §10, redirect), renewing its access, and what every call needs. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryKv, signJws } from "../../../kit/src/index.ts";
import { createJobber } from "../src/app.ts";
import { API, BASE, CLIENT_ID, env, fakeJobber, instance, RETURN, strangerKey } from "./helpers.ts";

test("sign-in: BizPlug's state, the settings page, Jobber's authorize with PKCE, a one-time code, then the connection token", async () => {
  const a = instance();
  const s = await a.signIn();
  // 1. The settings page, for this browser only (a cookie of this attempt's own name).
  assert.equal(s.start.status, 200);
  assert.match(s.start.text, /Connect Jobber to BizPlug/);
  assert.match(s.start.headers.get("set-cookie")!, /^bizplug_jobber_[A-Za-z0-9_-]+=.+HttpOnly; Secure; SameSite=Lax/);
  assert.match(s.start.headers.get("content-security-policy")!, /default-src 'none'/);
  // 2. On to Jobber with the app's client id, the adapter's callback, its own state and a PKCE challenge.
  assert.equal(s.cont.status, 302);
  const to = new URL(s.authorizeUrl);
  assert.equal(to.origin + to.pathname, `${API}/oauth/authorize`);
  assert.deepEqual([to.searchParams.get("client_id"), to.searchParams.get("redirect_uri"), to.searchParams.get("state"), to.searchParams.get("code_challenge_method")], [CLIENT_ID, `${BASE}/oauth/callback`, s.attempt, "S256"]);
  assert.ok(!s.authorizeUrl.includes(s.state), "BizPlug's state is not shown to Jobber");
  // 3. Jobber's code is exchanged form-encoded with the verifier; then back to BizPlug with a code that is not Jobber's.
  const exchange = a.jobber.calls.find((c) => c.kind === "token")!;
  assert.deepEqual([exchange.form!.grant_type, exchange.form!.redirect_uri, Boolean(exchange.form!.code_verifier)], ["authorization_code", `${BASE}/oauth/callback`, true]);
  assert.equal(s.back!.status, 302);
  assert.equal(s.returned!.origin + s.returned!.pathname, RETURN);
  assert.equal(s.returned!.searchParams.get("state"), s.state);
  assert.ok(!s.code.startsWith("jobber-code"));
  // 4. The code becomes a connection token, once.
  assert.equal(s.exchanged!.status, 200);
  assert.match(s.token, /^jbr_/);
  assert.equal(s.exchanged!.json.label, "Jobber: Bright Windows Ltd (4 services)");
  assert.equal((await a.bizplug.call("POST", "/v1/connect/token", { body: { code: s.code, state: s.state } })).status, 400, "a code works once");
  // The connection: the account, the settings, and the refresh token Jobber issued at sign-in, sealed.
  const conn = a.kit.tokens.open(s.token)!;
  assert.deepEqual({ ...conn, id: "x", refresh: conn.refresh.startsWith("refresh-") }, { id: "x", accountId: a.jobber.state.account.id, accountName: "Bright Windows Ltd", refresh: true, currency: "USD", timeZone: "America/Chicago", postalCodes: ["78701", "787*"] });
  const loc = await a.bizplug.call("GET", "/v1/location", { token: s.token });
  assert.deepEqual(loc.json, { id: a.jobber.state.account.id, name: "Bright Windows Ltd", currency: "USD", timezone: "America/Chicago", service_area: { postal_codes: ["78701", "787*"] }, methods: ["host_confirms"], visits: true });
  // Every GraphQL call names the API version.
  assert.ok(a.jobber.calls.filter((c) => c.kind === "graphql").every((c) => c.version === "2025-04-16"));
});

test("sign-in refusals: a bad state, a settings page with mistakes, a stranger's browser, a reused callback, Jobber's own Connect button", async () => {
  const a = instance();
  assert.equal((await a.bizplug.browse(`/connect?state=nonsense&return_url=${encodeURIComponent(RETURN)}`)).status, 400);
  const elsewhere = a.bizplug.state("https://evil.example/return");
  assert.equal((await a.bizplug.browse(`/connect?state=${encodeURIComponent(elsewhere)}&return_url=${encodeURIComponent("https://evil.example/return")}`)).status, 400);
  // The settings page answers its own mistakes, and goes on to nothing.
  const bad = await a.signIn({ currency: "XAU", time_zone: "America/Chicago", postal_codes: "" });
  assert.equal(bad.cont.status, 400);
  assert.match(bad.cont.text, /Choose the currency/);
  const zone = await a.signIn({ currency: "USD", time_zone: "Mars/Base", postal_codes: "" });
  assert.match(zone.cont.text, /time zone/);
  const codes = await a.signIn({ currency: "USD", time_zone: "America/Chicago", postal_codes: "<b>" });
  assert.match(codes.cont.text, /postal codes/);
  // A browser without the attempt's cookie gets nowhere.
  const s = await a.signIn();
  assert.equal((await a.bizplug.browse(`/connect/continue?attempt=${s.attempt}&currency=USD&time_zone=UTC`)).status, 400);
  assert.equal((await a.bizplug.browse(new URL(s.callback).pathname + new URL(s.callback).search, { cookie: s.cookie })).status, 400, "a callback is used once");
  const market = await a.bizplug.browse("/oauth/callback?code=abc");
  assert.match(market.text, /start from Integrations in your BizPlug portal/);
  // The same state opens one attempt.
  assert.equal((await a.bizplug.browse(`/connect?state=${encodeURIComponent(s.state)}&return_url=${encodeURIComponent(RETURN)}`)).status, 400);
  // An account with no visible service cannot be connected.
  a.jobber.state.products = a.jobber.state.products.filter((p) => p.category === "PRODUCT");
  const empty = await a.signIn();
  assert.match(empty.back!.text, /no visible service/);
});

test("renewal: the access token is renewed before it expires, the rotated refresh token replaces the old one, all sealed", async () => {
  const a = instance();
  const token = await a.connect();
  const conn = a.kit.tokens.open(token)!;
  const firstRefresh = conn.refresh;
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token })).status, 200);
  const tokenCalls = () => a.jobber.calls.filter((c) => c.kind === "token" && c.op === "refresh_token").length;
  assert.equal(tokenCalls(), 0);
  // 56 minutes later the access token is within 5 minutes of its end: renewed once, with the refresh token from sign-in.
  a.time.advance(56 * 60_000);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal(tokenCalls(), 1);
  assert.equal(a.jobber.calls.find((c) => c.op === "refresh_token")!.form!.refresh_token, firstRefresh);
  assert.ok(!a.jobber.state.refresh.has(firstRefresh), "Jobber rotated it: the one in the connection token no longer works");
  // An hour on, renewed again with the rotated one from the store, not the stale one in the token.
  a.time.advance(60 * 60_000);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal(tokenCalls(), 2);
  assert.notEqual(a.jobber.calls.filter((c) => c.op === "refresh_token")[1].form!.refresh_token, firstRefresh);
  // Nothing of Jobber's is readable in the store.
  const kept = JSON.stringify([...((a.store as unknown as { map: Map<string, unknown> }).map ?? new Map()).entries()]);
  for (const secret of [...a.jobber.state.refresh, ...a.jobber.state.access.keys()]) assert.ok(!kept.includes(secret));
  // A 401 from Jobber (access revoked there) renews once; when the refresh token is refused too, the business is told to connect again.
  a.jobber.state.access.clear();
  a.jobber.state.refresh.clear();
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  assert.match(gone.json.error.message, /connect the Jobber account again/);
});

test("without rotation, a store that lost the tokens falls back to the refresh token sealed in the connection token", async () => {
  const jobber = fakeJobber({ rotation: false });
  const a = instance({ jobber });
  const token = await a.connect();
  await a.store.delete(`jobber:oauth:${a.kit.tokens.open(token)!.id}`);
  const r = await a.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.equal(jobber.calls.filter((c) => c.op === "refresh_token").length, 1);
});

test("disconnecting forgets the tokens and tells Jobber; every call needs BizPlug's signature", async () => {
  const a = instance();
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: BASE, htm: "GET", htu: `${BASE}/v1/services`, iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "jobber" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/services");
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token, signature: once })).status, 401, "replayed");
  assert.equal((await a.bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).json.error.message, "This adapter connects with a sign-in, not a form.");
  assert.deepEqual((await a.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.ok(a.jobber.ops().includes("BizPlugDisconnect"));
  assert.equal(await a.store.get(`jobber:oauth:${a.kit.tokens.open(token)!.id}`), null);
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token })).status, 401);
});

test("configuration: the app's credentials are required on a server, and so is a store that survives a restart", () => {
  assert.throws(() => createJobber(env({ JOBBER_CLIENT_ID: "" }), { store: new MemoryKv() }), /JOBBER_CLIENT_ID/);
  assert.throws(() => createJobber(env(), { store: new MemoryKv() }), /STORE_URL/);
  assert.throws(() => createJobber(env({ JOBBER_API_VERSION: "latest" }), { store: new MemoryKv() }), /JOBBER_API_VERSION/);
  // On a developer's machine: the stand-in's app, and memory.
  const local = createJobber(env({ ADAPTER_BASE_URL: "http://localhost:8787", JOBBER_CLIENT_ID: "", JOBBER_CLIENT_SECRET: "" }), { store: new MemoryKv() });
  assert.equal(local.cfg.oauth.clientId, "bizplug-dev-client");
});
