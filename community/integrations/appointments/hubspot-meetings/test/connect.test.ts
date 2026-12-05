/** Connecting a HubSpot account: the access token checked with HubSpot and sealed in the token, the business's choices, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY, instance } from "./helpers.ts";

test("connect: the access token is checked with HubSpot and sealed in the token; nothing of it can be read there", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "HubSpot Meetings: Northwind (6 scheduling pages)");
  assert.match(r.json.connection_token, /^bph_/);
  assert.ok(!r.json.connection_token.includes(KEY) && !r.json.connection_token.includes("standin"));
  assert.ok(t.hs.calls.some((c) => c.path === "/account-info/2026-09/details"), "the account details check the token");
  assert.ok(t.hs.calls.filter((c) => c.path.includes("/book/")).every((c) => c.query.timezone === "America/New_York"), "each page read in the account's zone");
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "HubSpot Meetings: Northwind (6 scheduling pages)", services: 6, billing: { state: "free" } });
});

test("connect refuses what HubSpot refuses, and what cannot be a token, before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ access_token: "standin-wrong-token-not-a-hubspot-key" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "HubSpot refused this access token."]);
  const calls = t.hs.calls.length;
  for (const fields of [{}, { access_token: "short" }, { access_token: `${KEY} x` }, { access_token: KEY, time_zone: "New York" }, { access_token: KEY, meeting_links: "discovery;drop" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.hs.calls.length, calls, "nothing sent to HubSpot for a field that cannot be right");
  assert.equal((await connect({ access_token: KEY, meeting_links: "3101,9999" })).status, 400, "a page the account does not have");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: KEY } }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("a token without the scheduler scope is refused at connect", async () => {
  const t = instance();
  t.hs.state.scopes.delete("scheduler.meetings.meeting-link.read");
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: KEY } } });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
});

test("connect: only the pages the business chose, by id or slug, and its own time zone when it gives one", async () => {
  const t = instance();
  const token = await t.connect({ meeting_links: "northwind/discovery, 3102", time_zone: "America/Chicago" });
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { id: string }) => s.id), ["3101", "3102"]);
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.timezone, "America/Chicago");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=3103&from=2027-03-15", { token })).status, 404, "not one it chose");
});

test("a token HubSpot stops accepting asks for a reconnect; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.hs.state.keys.clear();
  t.time.advance(61_000);
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.hs.state.keys.add(KEY);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
