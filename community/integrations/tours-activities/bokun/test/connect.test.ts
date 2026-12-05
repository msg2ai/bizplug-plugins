/** Connecting a Bókun account: the OCTO token checked and sealed, BizPlug's signature required, status, location, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bookingUuid, fillBookingUrl } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { DUBAI_TOKEN, env, instance, TOKEN } from "./helpers.ts";

test("connect: the OCTO token is checked with Bókun and sealed into the connection token, never answered", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { octo_token: TOKEN } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Bókun: Amalfi Boat Tours (3 products)");
  assert.match(r.json.connection_token, /^bkn_/);
  assert.ok(!r.text.includes(TOKEN), "the token BizPlug keeps does not show the OCTO token");
  assert.deepEqual(t.octo.calls.map((c) => `${c.method} ${c.path}`), ["GET /supplier", "GET /products"]);
  assert.equal(t.octo.calls[0].headers.authorization, `Bearer ${TOKEN}`, "the token as given, vendor suffix included");
  assert.equal(t.octo.calls[1].headers["octo-capabilities"], "octo/pricing,octo/content");
});

test("connect: refused without BizPlug's signature, with a stranger's, with a token Bókun refuses, or with a booking page that is not https", async () => {
  const t = instance();
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { octo_token: TOKEN } }, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/connect", { body: { fields: { octo_token: TOKEN } } })).status, 401);
  const wrong = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { octo_token: "not-a-token" } } });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Bókun refused this OCTO token."]);
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).status, 400);
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { octo_token: TOKEN, booking_url: "http://amalfiboats.example/book" } } })).status, 400);
  t.octo.fail(0, (c) => c.path === "/supplier");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { octo_token: TOKEN } } })).status, 503, "Bókun down: try again");
});

test("status and location: the supplier, its time zone, currency and booking methods", async () => {
  const t = instance();
  const token = await t.connect({ booking_url: "https://amalfiboats.example/book/{product}?date={date}&time={time}&n={tickets}" });
  const s = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(s.json, { ok: true, label: "Bókun: Amalfi Boat Tours (3 products)", items: 3, billing: { state: "free" } });
  const l = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(l.json, { id: "64572", name: "Amalfi Boat Tours", currency: "EUR", timezone: "Europe/Rome", phone: "+39089000000", website: "https://amalfiboats.example/", methods: ["host_confirms", "instant", "partner_link"] });
  const dubai = instance();
  const dt = await dubai.connect({ octo_token: DUBAI_TOKEN });
  assert.deepEqual((await dubai.bizplug.call("GET", "/v1/location", { token: dt })).json, { id: "901", name: "Dunes Safari", currency: "AED", timezone: "Asia/Dubai", methods: ["instant"] });
});

test("reads need BizPlug's signature too; a token is useless once disconnected; Bókun refusing the token later is 401", async () => {
  const t = instance();
  const token = await t.connect();
  assert.equal((await t.bizplug.call("GET", "/v1/products", { token, signature: false })).status, 401);
  assert.equal((await t.stranger.call("GET", "/v1/products", { token })).status, 401);
  assert.equal((await t.bizplug.call("GET", "/v1/products", { token: "bkn_" + "x".repeat(40) })).status, 401);
  // The business deletes its key in Bókun.
  const other = instance();
  const t2 = await other.connect();
  delete other.octo.state.accounts[TOKEN];
  const refused = await other.bizplug.call("GET", "/v1/status", { token: t2 });
  assert.equal(refused.status, 401);
  assert.match(refused.json.error.message, /connect again/);
  assert.deepEqual((await t.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});

test("config: Bókun's OCTO address by default, https only, an Octo-Env for Ventrata's test supplier", () => {
  assert.equal(loadConfig(env(), { id: "bokun", tokenPrefix: "bkn" }).octoApi, "https://api.bokun.io/octo/v1");
  assert.equal(loadConfig(env({ BOKUN_OCTO_API: "https://api.bokuntest.com/octo/v1/" }), { id: "bokun", tokenPrefix: "bkn" }).octoApi, "https://api.bokuntest.com/octo/v1");
  assert.throws(() => loadConfig(env({ BOKUN_OCTO_API: "http://api.bokun.io/octo/v1" }), { id: "bokun", tokenPrefix: "bkn" }), /https/);
  assert.equal(loadConfig(env({ OCTO_ENV: "test" }), { id: "bokun", tokenPrefix: "bkn" }).octoEnv, "test");
  assert.throws(() => loadConfig(env({ OCTO_ENV: "staging" }), { id: "bokun", tokenPrefix: "bkn" }), /OCTO_ENV/);
});

test("helpers: a booking page filled in, and one OCTO uuid per offer", () => {
  assert.equal(fillBookingUrl("https://x.example/b/{product}?d={date}&t={time}&n={tickets}", { product: "1201", option: "DEFAULT", date: "2027-03-05", time: "09:30", tickets: 3 }), "https://x.example/b/1201?d=2027-03-05&t=09%3A30&n=3");
  assert.equal(fillBookingUrl("javascript:alert(1)//{product}", { product: "1", option: "1", date: "d", time: "t", tickets: 1 }), null);
  const u = bookingUuid("conn", "offer");
  assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(bookingUuid("conn", "offer"), u);
  assert.notEqual(bookingUuid("conn2", "offer"), u);
});
