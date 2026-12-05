/** Connecting: the data centre, the Self Client's refresh token or grant code, the workspace; the access token kept and renewed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLIENT_SECRET, GRANT, instance, WS } from "./helpers.ts";

test("connect: the refresh token is checked with Zoho in its own data centre and sealed in the token; nothing else is kept", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { data_centre: "eu", client_id: "1000.STANDINCLIENT00000000000000000", client_secret: CLIENT_SECRET, refresh_token: "1000.standinrefresh00000000000000.0000000000000000000000000000000" } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Zoho Bookings: Studio Dental Gent (4 services)");
  assert.match(r.json.connection_token, /^zbk_/);
  assert.ok(r.json.connection_token.length <= 2048);
  assert.ok(!r.json.connection_token.includes(CLIENT_SECRET), "sealed, not readable");
  assert.ok(t.zoho.calls.every((c) => c.host === "accounts.zoho.eu" || c.host === "www.zohoapis.eu"), "only the EU data centre is asked");
  assert.deepEqual(t.zoho.calls.find((c) => c.path === "oauth/v2/token")?.form.grant_type, "refresh_token");
  const loc = await t.bizplug.call("GET", "/v1/location", { token: r.json.connection_token });
  assert.deepEqual(loc.json, { id: WS, name: "Studio Dental Gent", timezone: "Europe/Brussels", currency: "EUR", booking_url: "https://studiodental.zohobookings.eu/portal-embed#/4100000000000001", methods: ["instant"] });
});

test("connect with a grant code: exchanged once for a refresh token, at the data centre's accounts server", async () => {
  const t = instance();
  const token = await t.connect({ refresh_token: "", grant_code: GRANT });
  const ex = t.zoho.calls.find((c) => c.path === "oauth/v2/token")!;
  assert.deepEqual([ex.host, ex.form.grant_type, ex.form.code], ["accounts.zoho.eu", "authorization_code", GRANT]);
  assert.equal(t.zoho.state.refreshes, 0, "the access token from the exchange is used first");
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).json.ok, true);
  const again = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { data_centre: "eu", client_id: "1000.STANDINCLIENT00000000000000000", client_secret: CLIENT_SECRET, grant_code: GRANT } } });
  assert.equal(again.status, 400, "a grant code is used once");
});

test("connect refuses what it cannot use, before or after asking Zoho", async () => {
  const t = instance();
  const ask = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields: { data_centre: "eu", client_id: "1000.STANDINCLIENT00000000000000000", client_secret: CLIENT_SECRET, refresh_token: "1000.standinrefresh00000000000000.0000000000000000000000000000000", ...fields } } });
  const before = t.zoho.calls.length;
  assert.equal((await ask({ data_centre: "https://evil.example" })).status, 400, "a data centre is a code from the list, never an address");
  assert.equal((await ask({ data_centre: "xx" })).status, 400);
  assert.equal((await ask({ grant_code: "1000.x0000000000" })).status, 400, "either a grant code or a refresh token");
  assert.equal((await ask({ client_secret: "" })).status, 400);
  assert.equal((await ask({ services: "a b <c>" })).status, 400);
  assert.equal(t.zoho.calls.length, before, "nothing was sent to Zoho for those");
  const wrong = await ask({ refresh_token: "1000.wrongwrongwrong" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error.message, /data centre/);
  assert.equal((await ask({ data_centre: "sa" })).status, 400, "the account is not in the Saudi data centre: Zoho's SA server does not know it");
  assert.equal((await ask({ workspace: "999" })).status, 400);
  assert.equal((await ask({ services: "4100000000000999" })).status, 400);
  assert.equal((await ask({ services: "4100000000000103" })).status, 400, "only a class: nothing one-to-one to book");
});

test("the access token is kept for its hour, renewed once when it ends, and once when Zoho refuses it", async () => {
  const t = instance();
  const token = await t.connect();
  const first = t.zoho.state.refreshes;
  await t.bizplug.call("GET", "/v1/services", { token });
  t.time.advance(61_000);
  await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(t.zoho.state.refreshes, first, "one access token for every call within the hour");
  t.time.advance(3600_000);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal(t.zoho.state.refreshes, first + 1);
  t.zoho.state.access.clear();
  t.time.advance(61_000);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200, "a refused access token is renewed and the call made again");
  assert.equal(t.zoho.state.refreshes, first + 2);
  t.zoho.state.refreshTokens.clear();
  t.zoho.state.access.clear();
  t.time.advance(61_000);
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"], "a revoked refresh token: connect again");
});
