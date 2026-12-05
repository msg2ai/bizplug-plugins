/** Connecting a Checkfront account: the address and the token pair checked and sealed, BizPlug's signature, status. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostOf, loadConfig } from "../src/config.ts";
import { ratedFor } from "../src/app.ts";
import { API, HOST, KEY, SECRET, fakeCheckfront, makeApp, secrets } from "./helpers.ts";

test("connect: the token pair is checked with Checkfront as HTTP Basic and sealed into the token, never answered", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { host: "https://velo.checkfront.com/", api_key: KEY, api_secret: SECRET } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Checkfront: Velo & Co (4 to rent)");
  assert.match(r.json.connection_token, /^chf_[A-Za-z0-9_-]+$/);
  assert.ok(!r.text.includes(KEY) && !r.text.includes(SECRET));
  assert.deepEqual(app.system.calls.map((c) => `${c.method} ${c.path}`).sort(), ["GET /booking/form", "GET /company", "GET /item"]);
  assert.equal(app.system.calls[0].auth, `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`);
  const token = r.json.connection_token;
  const s = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(s.json, { ok: true, label: "Checkfront: Velo & Co (4 to rent)", resources: 4, billing: { state: "free" } });
});

test("connect: refused for a wrong pair, another host, a missing secret, an unknown currency, or a field staff must fill in", async () => {
  const app = makeApp();
  const no = async (fields: Record<string, unknown>) => app.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await no({ host: "velo", api_key: KEY, api_secret: "nope" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Checkfront refused this API key and secret."]);
  assert.equal((await no({ host: "evil.example.com", api_key: KEY, api_secret: SECRET })).status, 400);
  assert.equal((await no({ host: "velo", api_key: KEY })).status, 400);
  assert.equal((await no({ host: "velo", api_key: KEY, api_secret: SECRET, resource_type: "spaceship" })).status, 400);
  assert.equal((await no({ host: "velo", api_key: KEY, api_secret: SECRET, lead_minutes: "-5" })).status, 400);
  const huf = makeApp({ system: fakeCheckfront({ currency: "XYZ" }) });
  const h = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { host: "velo", api_key: KEY, api_secret: SECRET } } });
  assert.equal(h.status, 400);
  assert.match(h.json.error.message, /XYZ/);
  const licence = makeApp({ system: fakeCheckfront({ required: "customer_licence" }) });
  const l = await licence.bizplug.call("POST", "/v1/connect", { body: { fields: { host: "velo", api_key: KEY, api_secret: SECRET } } });
  assert.equal(l.status, 400);
  assert.match(l.json.error.message, /Driver licence/);
});

test("connect: an account Checkfront moved (301) is not followed; Checkfront down is 503", async () => {
  const moved = makeApp({ system: fakeCheckfront({ on: () => new Response("", { status: 301, headers: { location: "https://velo.bookingplatform.app/api/3.0/company" } }) }) });
  const r = await moved.bizplug.call("POST", "/v1/connect", { body: { fields: { host: "velo", api_key: KEY, api_secret: SECRET } } });
  assert.equal(r.status, 503);
  assert.match(r.json.error.message, /velo\.bookingplatform\.app/);
  const down = makeApp({ system: fakeCheckfront({ on: () => new Response("", { status: 502 }) }) });
  assert.equal((await down.bizplug.call("POST", "/v1/connect", { body: { fields: { host: "velo", api_key: KEY, api_secret: SECRET } } })).status, 503);
});

test("BizPlug's signature on every call; a pair revoked later is 401 with a way out; disconnecting ends the token", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/resources", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/resources")).status, 401);
  app.system.revoke(KEY);
  const s = await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(s.status, 401);
  assert.match(s.json.error.message, /connect again/);
  const other = makeApp();
  const t2 = await other.connect();
  assert.deepEqual((await other.bizplug.call("DELETE", "/v1/connect", { token: t2 })).json, { ok: true });
  assert.equal((await other.bizplug.call("GET", "/v1/status", { token: t2 })).status, 401);
});

test("config and helpers: the address as typed, only Checkfront's domains; day and hour items rated as Checkfront counts", () => {
  const domains = ["checkfront.com", "bookingplatform.app"];
  assert.equal(hostOf("velo", domains), HOST);
  assert.equal(hostOf("https://Velo.checkfront.com/reserve", domains), HOST);
  assert.equal(hostOf("velo.bookingplatform.app", domains), "velo.bookingplatform.app");
  assert.equal(hostOf("velo.checkfront.com.evil.example", domains), null);
  assert.equal(hostOf("http://velo.checkfront.com", domains), null);
  assert.ok(API.startsWith("https://"));
  assert.throws(() => loadConfig({ ADAPTER_BASE_URL: "https://checkfront.adapter.example", ...secrets(), CHECKFRONT_DOMAINS: "not a host" }), /CHECKFRONT_DOMAINS/);
  // 24 hours from 10:00 is one day; 25 hours two; Checkfront's dates are inclusive.
  assert.deepEqual(ratedFor("D", Date.parse("2027-03-10T09:00:00Z"), Date.parse("2027-03-11T09:00:00Z"), "Europe/Amsterdam"), { start_date: "20270310", end_date: "20270310", units: 1, per: "day" });
  assert.deepEqual(ratedFor("D", Date.parse("2027-03-10T09:00:00Z"), Date.parse("2027-03-11T10:00:00Z"), "Europe/Amsterdam"), { start_date: "20270310", end_date: "20270311", units: 2, per: "day" });
  assert.deepEqual(ratedFor("H", Date.parse("2027-03-10T09:00:00Z"), Date.parse("2027-03-10T11:00:00Z"), "Europe/Amsterdam"), { start_date: "20270310", end_date: "20270310", start_time: "10:00", end_time: "12:00", units: 2, per: "hour" });
});
