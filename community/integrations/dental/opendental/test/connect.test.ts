/** Connecting an Open Dental practice: the customer key checked with Open Dental and sealed in the token, the business's choices, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CUSTOMER_KEY, DEVELOPER_KEY, FIELDS, env, instance } from "./helpers.ts";
import { createOpenDental } from "../src/app.ts";

test("connect: the customer key is checked with Open Dental (ODFHIR developer/customer) and sealed in the token", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Open Dental: Lakeside Family Dental (2 appointment types)", "hidden and length-less types are not offered");
  assert.ok(!r.json.connection_token.includes(CUSTOMER_KEY) && !r.json.connection_token.includes("StandIn"));
  const first = t.od.calls[0];
  assert.deepEqual([first.method, first.path, first.query, first.auth], ["GET", "/preferences", { PrefName: "PracticeTitle" }, `ODFHIR ${DEVELOPER_KEY}/${CUSTOMER_KEY}`]);
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Open Dental: Lakeside Family Dental (2 appointment types)", services: 2, billing: { state: "free" } });
});

test("connect refuses what Open Dental refuses, and what cannot be right before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ ...FIELDS, customer_key: "SomeOtherKey0001" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error.message, /refused this customer key/);
  const calls = t.od.calls.length;
  for (const fields of [{}, { customer_key: "short" }, { customer_key: "with space 0001" }, { customer_key: CUSTOMER_KEY }, { ...FIELDS, time_zone: "Chicago" }, { ...FIELDS, booking: "maybe" }, { ...FIELDS, providers: "1;2" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.od.calls.length, calls, "nothing sent to Open Dental for a field that cannot be right");
  assert.equal((await connect({ ...FIELDS, appointment_types: "1,3" })).status, 400, "a hidden type");
  assert.equal((await connect({ ...FIELDS, providers: "1,4" })).status, 400, "not a person");
  assert.equal((await connect({ ...FIELDS, confirmed_status: "Confirmed!!" })).status, 400, "not one of the practice's statuses");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401, "BizPlug's signature is required");
  t.od.fail(400, (c) => c.path === "/preferences");
  assert.match((await connect(FIELDS)).json.error.message, /eConnector/, "an office that is offline");
});

test("connect: the business's choices of types, providers, confirmation status and booking", async () => {
  const t = instance();
  const token = await t.connect({ appointment_types: "2", providers: "2", confirmed_status: "appointment confirmed", booking: "instant" });
  assert.deepEqual((await t.bizplug.call("GET", "/v1/services", { token })).json.services.map((s: { id: string; methods: string[] }) => [s.id, s.methods]), [["2", ["instant"]]]);
  assert.deepEqual((await t.bizplug.call("GET", "/v1/staff", { token })).json.staff, [{ id: "2", name: "Bruce Bently" }]);
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=1&from=2027-03-15", { token })).status, 404, "not one it chose");
  assert.ok(t.od.calls.some((c) => c.path === "/definitions" && c.query.Category === "2"));
});

test("a key Open Dental stops accepting asks for a reconnect; a disconnected token never opens again; no developer key, no start", async () => {
  const t = instance();
  const token = await t.connect();
  t.od.state.customerKeys.clear();
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.od.state.customerKeys.add(CUSTOMER_KEY);
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.throws(() => createOpenDental(env({ OPENDENTAL_DEVELOPER_KEY: "" })), /OPENDENTAL_DEVELOPER_KEY/);
  assert.throws(() => createOpenDental(env({ OPENDENTAL_API_BASE: "http://api.opendental.example/api/v1" })), /OPENDENTAL_API_BASE/);
});
