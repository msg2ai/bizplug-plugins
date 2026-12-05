/** Connecting a NexHealth location: the API key exchanged for a bearer token, the practice and location checked, the key sealed in the token. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIELDS, KEY, LOCATION, instance } from "./helpers.ts";

test("connect: the key becomes a bearer token, the location is read, and nothing of the key can be read in the token", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "NexHealth: Bright Smiles Dental (4 appointment types)");
  assert.match(r.json.connection_token, /^nex_/);
  assert.ok(!r.json.connection_token.includes(KEY) && !r.json.connection_token.includes("standin"));
  const auth = t.nex.calls.find((c) => c.path === "/authenticates")!;
  assert.deepEqual([auth.method, auth.auth, auth.version], ["POST", KEY, "v3.0.0"], "the raw key, no Bearer");
  const rest = t.nex.calls.filter((c) => c.path !== "/authenticates");
  assert.ok(rest.every((c) => /^Bearer /.test(c.auth ?? "") && c.version === "v3.0.0" && c.agent?.startsWith("BizPlug-NexHealth-Adapter")));
  assert.ok(rest.filter((c) => c.path !== `/locations/${LOCATION}`).every((c) => c.query.get("subdomain") === "bright-smiles"));
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "NexHealth: Bright Smiles Dental (4 appointment types)", services: 4, billing: { state: "free" } });
  assert.equal(t.nex.calls.filter((c) => c.path === "/authenticates").length, 1, "one bearer token for the hour");
});

test("connect refuses what NexHealth refuses, and what cannot be right before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
  const wrong = await connect({ api_key: "nexwrongkey00000000" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "NexHealth refused this API key."]);
  assert.match((await connect({ subdomain: "other-practice" })).json.error.message, /did not let this key reach/);
  assert.match((await connect({ location_id: "999" })).json.error.message, /did not let this key reach/);
  const fresh = instance();
  for (const fields of [{ api_key: "" }, { api_key: "bad key" }, { subdomain: "" }, { subdomain: "Bright_Smiles!" }, { location_id: "abc" }, { booking_url: "http://brightsmiles.example/book" }, { appointment_types: "101;drop" }])
    assert.equal((await fresh.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } })).status, 400, JSON.stringify(fields));
  assert.equal(fresh.nex.calls.length, 0, "nothing sent to NexHealth for a field that cannot be right");
  assert.equal((await connect({ appointment_types: "101,999" })).status, 400, "a type the location does not have");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("a location NexHealth does not write into yet: only its booking page, and without one no connection", async () => {
  const t = instance();
  t.nex.state.location.insert_appt_client = false;
  const token = await t.connect();
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services[0].methods, ["partner_link"]);
  const none = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, booking_url: "" } } });
  assert.match(none.json.error.message, /insert_appt_client/);
  t.nex.state.location.inactive = true;
  assert.match((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).json.error.message, /inactive/);
});

test("a bearer token that ends is renewed; a key NexHealth stops taking asks for a reconnect; disconnecting ends the token", async () => {
  const t = instance();
  const token = await t.connect();
  t.time.advance(51 * 60_000);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal(t.nex.calls.filter((c) => c.path === "/authenticates").length, 2, "renewed after 50 minutes");
  t.nex.state.tokens.clear();
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200, "a token NexHealth refused is renewed once");
  t.nex.state.keys.clear();
  t.nex.state.tokens.clear();
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.nex.state.keys.add(KEY);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
