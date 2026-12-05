/** Connecting a restaurant by signing in at Lightspeed, its tokens renewed one at a time, and BizPlug's signature on every call. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryKv } from "../../../kit/src/index.ts";
import { BASE, BL, CLIENT, CODE, MENU, makeApp, RETURN } from "./helpers.ts";

test("the sign-in goes to Lightspeed with the client, the callback, the scopes and an attempt of its own", async () => {
  const app = makeApp();
  const { start, settings } = await app.signIn();
  assert.equal(start.status, 302);
  const to = new URL(start.location!);
  assert.equal(to.origin + to.pathname, "https://auth.lsk-prod.app/realms/k-series/protocol/openid-connect/auth");
  assert.deepEqual(Object.fromEntries([...to.searchParams].filter(([k]) => k !== "state")), { client_id: CLIENT.id, response_type: "code", redirect_uri: `${BASE}/oauth/callback`, scope: "orders-api financial-api offline_access" });
  assert.match(start.cookie, /^bizplug_connect_[A-Za-z0-9_-]+=/);
  // The settings page: the location's menu and its takeaway profile only (not "Dine in").
  assert.equal(settings.status, 200);
  assert.match(settings.type, /text\/html/);
  assert.match(settings.text, new RegExp(`value="${BL}\\.${MENU}">Online<`));
  assert.match(settings.text, new RegExp(`value="${BL}\\.takeaway">Takeaway<`));
  assert.doesNotMatch(settings.text, /Dine in/);
  const token = app.system.to("/token")[0];
  assert.equal(token.auth, `Basic ${Buffer.from(`${CLIENT.id}:${CLIENT.secret}`).toString("base64")}`);
  assert.equal(token.body.get("grant_type"), "authorization_code");
});

test("connect: the choices are sealed in the token, a webhook endpoint is made, and the code works once", async () => {
  const app = makeApp();
  const token = await app.connect({ pickup_hours: "mon-sun 11:00-22:00", lead_minutes: "25" });
  assert.match(token, /^lsk_/);
  const conn = app.kit.tokens.open(token)!;
  assert.deepEqual({ ...conn, id: "x", endpointId: "e" }, { id: "x", businessLocationId: BL, name: "Bistro Noord Amsterdam", currency: "EUR", timeZone: "Europe/Amsterdam", menuId: MENU, profile: "takeaway", endpointId: "e", hours: "mon-sun 11:00-22:00", leadMinutes: 25 });
  assert.equal(conn.endpointId, `bizplug-${conn.id}`);
  const hook = app.system.state.webhooks.get(conn.endpointId)!;
  assert.deepEqual([hook.url, hook.withBasicAuth, hook.username], [`${BASE}/webhook/${conn.id}`, true, "bizplug"]);
  assert.ok(hook.password.length >= 20 && !token.includes(hook.password));
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Lightspeed: Bistro Noord Amsterdam (6 items)", items: 6, billing: { state: "free" } });
});

test("connect: a wrong browser, a reused attempt, a forged state or a refused code connect nothing", async () => {
  const app = makeApp();
  const bad = await app.browse(`/connect?state=${encodeURIComponent(app.bizplug.state("https://evil.example/x"))}&return_url=${encodeURIComponent("https://evil.example/x")}`);
  assert.equal(bad.status, 400);
  const st = app.bizplug.state(RETURN);
  const start = await app.browse(`/connect?state=${encodeURIComponent(st)}&return_url=${encodeURIComponent(RETURN)}`);
  assert.equal((await app.browse(`/connect?state=${encodeURIComponent(st)}&return_url=${encodeURIComponent(RETURN)}`)).status, 400, "the same state twice");
  const attempt = new URL(start.location!).searchParams.get("state")!;
  assert.equal((await app.browse(`/oauth/callback?code=${CODE}&state=${attempt}`, "bizplug_connect_x=yyyyyyyyyyyyyyyyyyyy")).status, 400, "another browser");
  assert.equal((await app.browse(`/oauth/callback?code=${CODE}&state=${attempt}`, start.cookie)).status, 400, "spent");
  // A code Lightspeed refuses.
  const s2 = app.bizplug.state(RETURN);
  const start2 = await app.browse(`/connect?state=${encodeURIComponent(s2)}&return_url=${encodeURIComponent(RETURN)}`);
  const a2 = new URL(start2.location!).searchParams.get("state")!;
  const refused = await app.browse(`/oauth/callback?code=not-a-code&state=${a2}`, start2.cookie);
  assert.deepEqual([refused.status, /refused the sign-in/.test(refused.text)], [400, true]);
});

test("connect: a menu and profile of different locations, or unreadable hours, show the page again", async () => {
  const app = makeApp();
  const s = await app.signIn();
  const finish = (q: Record<string, string>) => app.browse(`/connect/finish?${new URLSearchParams({ attempt: s.attempt, menu: `${BL}.${MENU}`, profile: `${BL}.takeaway`, ...q })}`, s.cookie);
  assert.match((await finish({ profile: "123.takeaway" })).text, /same location/);
  assert.match((await finish({ pickup_hours: "weekdays" })).text, /Pickup hours must read like/);
  assert.match((await finish({ lead_minutes: "-1" })).text, /whole number/);
  const done = await finish({});
  assert.equal(done.status, 302);
  const back = new URL(done.location!);
  assert.equal(back.origin + back.pathname, RETURN);
  assert.equal((await finish({})).status, 400, "finished once");
  const code = back.searchParams.get("code")!;
  assert.equal((await app.bizplug.call("POST", "/v1/connect/token", { body: { code, state: "another state" } })).status, 400, "the code is for its own state");
  assert.equal((await app.bizplug.call("POST", "/v1/connect/token", { body: { code, state: s.state } })).status, 400, "and spent by a wrong try");
});

test("connect: an account with no location that online orders could use is told why", async () => {
  const app = makeApp();
  app.system.state.finance.length = 0;
  const s = await app.signIn();
  assert.equal(s.settings.status, 400);
  assert.match(s.settings.text, /No location of this Lightspeed account/);
});

test("tokens: renewed after 25 minutes with the single-use refresh token, once among callers, and written back", async () => {
  const app = makeApp();
  const token = await app.connect();
  const conn = app.kit.tokens.open(token)!;
  const before = await (await import("../src/tokens.ts")).createTokens(app.kit, app.cfg.oauth, { fetch: app.system.fetch }).read(conn.id);
  app.time.advance(26 * 60_000);
  const [a, b] = await Promise.all([app.bizplug.call("GET", "/v1/menu", { token }), app.bizplug.call("GET", "/v1/location", { token })]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const refreshes = app.system.to("/token").filter((c) => c.body.get("grant_type") === "refresh_token");
  assert.equal(refreshes.length, 1, "one renewal");
  assert.equal(refreshes[0].body.get("refresh_token"), before!.refresh);
  assert.ok(!app.system.state.refresh.has(before!.refresh), "the old refresh token is spent");
  // A refresh token Lightspeed no longer takes ends the connection: BizPlug shows the business (401).
  app.system.state.refresh.clear();
  app.time.advance(26 * 60_000);
  const gone = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
});

test("every call needs BizPlug's signature; disconnecting removes the webhook and the tokens", async () => {
  const app = makeApp();
  const token = await app.connect();
  const conn = app.kit.tokens.open(token)!;
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/menu")).status, 401, "no token");
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).status, 404, "no form: a sign-in");
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal(app.system.state.webhooks.size, 0);
  assert.equal(await app.kit.store.get(`oauth:${conn.id}`), null);
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});

test("outside this machine the adapter needs a store that survives a restart", () => {
  assert.throws(() => makeApp({ store: new MemoryKv() }), /STORE_URL/);
});
