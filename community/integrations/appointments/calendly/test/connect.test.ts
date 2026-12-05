/** Connecting a Calendly account: the access token checked with Calendly and sealed in the token, the business's choices, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY, instance } from "./helpers.ts";

test("connect: the access token is checked with Calendly and sealed in the token; nothing of it can be read there", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Calendly: Studio Dental Gent (5 event types)", "paid, secret and meeting-poll event types are not offered");
  assert.match(r.json.connection_token, /^cly_/);
  assert.ok(r.json.connection_token.length <= 2048);
  assert.ok(!r.json.connection_token.includes(KEY.slice(0, 20)) && !r.json.connection_token.includes("standin"));
  assert.ok(t.cal.calls.some((c) => c.path === "/users/me"), "GET /users/me checks the token");
  assert.deepEqual(t.cal.calls.find((c) => c.path === "/event_types")!.query, { user: "https://api.calendly.com/users/USERSTUDIO000001", active: "true", count: "100" });
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Calendly: Studio Dental Gent (5 event types)", services: 5, billing: { state: "free" } });
});

test("connect refuses what Calendly refuses, and what is not an access token, before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ access_token: "eyJhbGciOiJub25lIn0.eyJub3QiOiJ0aGUga2V5In0.bm90LXRoZS1rZXk" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Calendly refused this access token."]);
  const calls = t.cal.calls.length;
  for (const fields of [{}, { access_token: "not-a-token" }, { access_token: `${KEY} x` }, { access_token: KEY, time_zone: "Brussels" }, { access_token: KEY, event_types: "check-up;drop table" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.cal.calls.length, calls, "nothing sent to Calendly for a field that cannot be right");
  assert.equal((await connect({ access_token: KEY, event_types: "check-up,nope" })).status, 400, "an event type the user does not have");
  assert.equal((await connect({ access_token: KEY, event_types: "whitening" })).status, 400, "only a paid one: nothing to book here");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: KEY } }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("connect: only the event types the business chose, by slug or uuid (a secret one too), and its own time zone when it gives one", async () => {
  const t = instance();
  const token = await t.connect({ event_types: "check-up, SECRET0000000001", time_zone: "Europe/Amsterdam" });
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { id: string }) => s.id), ["CHECKUP000000001", "SECRET0000000001"]);
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.timezone, "Europe/Amsterdam");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=CONSULT000000001&from=2027-03-29", { token })).status, 404, "not one it chose");
});

test("Calendly's example time zone with a space reads as the zone it means", async () => {
  const t = instance();
  t.cal.state.me.timezone = "America/New York";
  const token = await t.connect();
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.timezone, "America/New_York");
});

test("a token Calendly stops accepting asks for a reconnect; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.cal.state.keys.clear();
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.cal.state.keys.add(KEY);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
