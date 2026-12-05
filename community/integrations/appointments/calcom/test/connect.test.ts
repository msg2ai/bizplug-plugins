/** Connecting a Cal.com account: the API key checked with Cal.com and sealed in the token, the business's choices, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY, instance } from "./helpers.ts";

test("connect: the API key is checked with Cal.com and sealed in the token; nothing of it can be read there", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Cal.com: Studio Dental Gent (6 event types)", "the hidden one is not offered");
  assert.ok(!r.json.connection_token.includes(KEY) && !r.json.connection_token.includes("standin"));
  assert.ok(t.cal.calls.some((c) => c.path === "/me" && c.version === null), "GET /v2/me checks the key");
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Cal.com: Studio Dental Gent (6 event types)", services: 6, billing: { state: "free" } });
});

test("connect refuses what Cal.com refuses, and what is not a Cal.com key, before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ api_key: "cal_live_thisisnotthekey000000" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Cal.com refused this API key."]);
  const calls = t.cal.calls.length;
  for (const fields of [{}, { api_key: "not-a-cal-key-0000" }, { api_key: `${KEY} ` + "x" }, { api_key: KEY, time_zone: "Brussels" }, { api_key: KEY, event_types: "check-up;drop table" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.cal.calls.length, calls, "nothing sent to Cal.com for a field that cannot be right");
  assert.equal((await connect({ api_key: KEY, event_types: "check-up,9999" })).status, 400, "an event type the account does not have");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("connect: only the event types the business chose, by id or slug, and its own time zone when it gives one", async () => {
  const t = instance();
  const token = await t.connect({ event_types: "check-up, 1202", time_zone: "Europe/Amsterdam" });
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { id: string }) => s.id), ["1201", "1202"]);
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.timezone, "Europe/Amsterdam");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=1203&from=2027-03-29", { token })).status, 404, "not one it chose");
});

test("a key Cal.com stops accepting asks for a reconnect; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.cal.state.keys.clear();
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.cal.state.keys.add(KEY);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
