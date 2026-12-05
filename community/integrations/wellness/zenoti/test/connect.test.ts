/** Connecting a Zenoti center: the API key checked with Zenoti and sealed in the token, which center, its time zone, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CENTER, KEY, instance } from "./helpers.ts";

test("connect: the API key is checked by listing the centers and sealed in the token; nothing of it can be read there", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Zenoti: Lumen Med Spa Amsterdam (3 services)", "add-ons and services hidden from the catalog are not offered");
  assert.ok(!r.json.connection_token.includes(KEY) && !r.json.connection_token.includes(KEY.slice(0, 16)));
  const centers = t.zen.calls.find((c) => c.path === "/v1/centers")!;
  assert.equal(centers.auth, `apikey ${KEY}`, "Authorization: apikey <key>, as Zenoti's Authentication guide says");
  assert.deepEqual(centers.query, { expand: "working_hours", Page: "1", Size: "100" });
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Zenoti: Lumen Med Spa Amsterdam (3 services)", services: 3, billing: { state: "free" } });
});

test("connect refuses what Zenoti refuses, and what cannot be a key or a center, before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ api_key: "0000000000000000000000000000000000000000000000000000000000000000" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Zenoti refused this API key."]);
  const calls = t.zen.calls.length;
  for (const fields of [{}, { api_key: "short" }, { api_key: `${KEY} x` }, { api_key: KEY, time_zone: "Amsterdam" }, { api_key: KEY, center: "AMS01; drop" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.zen.calls.length, calls, "nothing sent to Zenoti for a field that cannot be right");
  assert.equal((await connect({ api_key: KEY, center: "NOPE01" })).status, 400, "a center the key does not see");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("an organization with several centers names one, by code or id; the time zone is Zenoti's Windows zone read as IANA, or the business's own", async () => {
  const t = instance();
  t.zen.addCenter();
  const many = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.deepEqual([many.status, many.json.error.message], [400, "This organization has 2 centers: give center, the id or code of the one to book in."]);
  const byCode = await t.connect({ center: "ams01" });
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token: byCode })).json.id, CENTER);
  const byId = await t.connect({ center: CENTER.toUpperCase(), time_zone: "Europe/Amsterdam" });
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token: byId })).json.timezone, "Europe/Amsterdam");

  t.zen.state.centers[0].location.time_zone.standard_name = "Some Unknown Standard Time";
  const unknown = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, center: "AMS01" } } });
  assert.deepEqual([unknown.status, unknown.json.error.message], [400, 'This adapter cannot read Zenoti\'s time zone "Some Unknown Standard Time" for the center: give time_zone.']);
});

test("a center with nothing guests can book online is not connected", async () => {
  const t = instance();
  for (const s of t.zen.state.services) s.catalog_info.can_book = false;
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.deepEqual([r.status, r.json.error.message], [400, "This Zenoti center has no service guests can book online: enable one for the online catalog."]);
});

test("a key Zenoti stops accepting asks for a reconnect; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.zen.state.keys.clear();
  t.time.advance(61_000);
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.zen.state.keys.add(KEY);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
