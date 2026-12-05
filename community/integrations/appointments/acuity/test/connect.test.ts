/** Connecting an Acuity Scheduling account: the user id and API key checked with Acuity and sealed in the token, the business's choices, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY, USER, instance } from "./helpers.ts";

test("connect: the user id and API key are checked with GET /me over Basic auth and sealed in the token; nothing of them can be read there", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { user_id: USER, api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Acuity Scheduling: Studio Dental Gent (4 appointment types)", "private and deleted types are not offered");
  assert.ok(!r.json.connection_token.includes(KEY) && !r.json.connection_token.includes(USER));
  assert.ok(t.acuity.calls.some((c) => c.path === "/me"), "GET /me checks the pair");
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Acuity Scheduling: Studio Dental Gent (4 appointment types)", services: 4, billing: { state: "free" } });
});

test("connect refuses what Acuity refuses, and fields that cannot be right, before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ user_id: USER, api_key: "notthekey00000000" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Acuity Scheduling refused this user id and API key."]);
  const calls = t.acuity.calls.length;
  for (const fields of [{}, { api_key: KEY }, { user_id: "abc", api_key: KEY }, { user_id: USER, api_key: "has space" }, { user_id: USER, api_key: KEY, appointment_types: "101;drop" }, { user_id: USER, api_key: KEY, paid_types: "never" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.acuity.calls.length, calls, "nothing sent to Acuity for a field that cannot be right");
  assert.equal((await connect({ user_id: USER, api_key: KEY, appointment_types: "101,9999" })).status, 400, "a type the account does not have");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { user_id: USER, api_key: KEY } }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("connect: only the types the business chose, a private one included when it is chosen", async () => {
  const t = instance();
  const token = await t.connect({ appointment_types: "101, 104" });
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { id: string }) => s.id), ["101", "104"]);
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=102&from=2027-03-29", { token })).status, 404, "not one it chose");
});

test("a pair Acuity stops accepting asks for a reconnect; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.acuity.state.keys.clear();
  t.time.advance(61_000);
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.acuity.state.keys.add(`${USER}:${KEY}`);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
