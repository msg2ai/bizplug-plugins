/** Connecting a Boulevard business: the app's credentials checked with Boulevard and sealed in the token, the location, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUSINESS_ID, CLIENT_ID, CLIENT_SECRET, FIELDS, HOST, LOCATION, instance } from "./helpers.ts";

test("connect: a client credentials token from Boulevard's token endpoint, the business read, everything sealed in the token", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Boulevard: Glow Med Spa Santa Monica (4 services)", "the disabled service and the gift card are not services");
  for (const secret of [CLIENT_SECRET, CLIENT_ID, BUSINESS_ID]) assert.ok(!r.json.connection_token.includes(secret));
  const tokenCall = t.blvd.calls.find((c) => c.api === "token")!;
  assert.deepEqual(tokenCall.body, { grant_type: "client_credentials", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, business_id: BUSINESS_ID, resource: `${HOST}/api/2026-06/client` });
  assert.ok(t.blvd.calls.some((c) => c.api === "client" && c.op === "business"));
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Boulevard: Glow Med Spa Santa Monica (4 services)", services: 4, billing: { state: "free" } });
});

test("connect refuses what Boulevard refuses, and what cannot be right, before calling it", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
  const wrong = await connect({ client_secret: "d3Jvbmctc2VjcmV0LTAwMDAwMDAwMDAwMA==" });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "Boulevard refused these credentials, or the app is not installed on this business."]);
  t.blvd.state.apps.get(CLIENT_ID)!.installedOn.clear();
  assert.equal((await connect({})).status, 400, "the app is not installed on the business (invalid_grant)");
  t.blvd.state.apps.get(CLIENT_ID)!.installedOn.add(BUSINESS_ID);
  const calls = t.blvd.calls.length;
  for (const fields of [{ business_id: "glow" }, { client_id: "x" }, { client_secret: "short" }, { currency: "EUR" }, { booking_url: "http://glow.example/book" }, { location_id: "a location" }])
    assert.equal((await connect(fields as unknown as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.blvd.calls.length, calls, "nothing sent to Boulevard for a field that cannot be right");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("connect: one location per connection; with several, the business names one (an id or its bare uuid)", async () => {
  const t = instance();
  t.blvd.state.locations.push({ ...t.blvd.state.locations[0], id: "urn:blvd:Location:00000000-0000-4000-8000-000000000002", name: "Glow Med Spa Venice" });
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.deepEqual([r.status, r.json.error.message], [400, "This business has 2 locations: give location_id, one connection per location."]);
  const token = await t.connect({ location_id: LOCATION.slice("urn:blvd:Location:".length) });
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.id, LOCATION);
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, location_id: "urn:blvd:Location:00000000-0000-4000-8000-000000000009" } } })).status, 400);
});

test("connect: a location without online booking, or a card required with no page of the business's own, cannot connect", async () => {
  const t = instance();
  t.blvd.state.locations[0].allowOnlineBooking = false;
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).status, 400);
  t.blvd.state.locations[0].allowOnlineBooking = true;
  t.blvd.state.paymentInfoRequired = true;
  const { booking_url: _, ...without } = FIELDS;
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: without } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /card/);
  t.blvd.state.business.customBookingUrl = "https://glow.example/online-booking";
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: without } })).status, 200, "Boulevard's customBookingUrl is the page");
});

test("credentials Boulevard stops accepting ask for a reconnect; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.blvd.state.apps.get(CLIENT_ID)!.installedOn.clear();
  t.blvd.state.tokens.clear();
  t.time.advance(61_000);
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.blvd.state.apps.get(CLIENT_ID)!.installedOn.add(BUSINESS_ID);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200, "a token is minted again");
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
