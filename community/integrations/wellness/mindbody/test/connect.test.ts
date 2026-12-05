/** Connecting a Mindbody site: the staff login checked by issuing a user token, the site and location read, everything sealed in the token; BizPlug's signature; disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { API_KEY, FIELDS, PASSWORD, instance } from "./helpers.ts";

test("connect: the staff login is checked with Mindbody and sealed in the token; nothing of it can be read there", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Mindbody: Lotus Med Spa (3 session types)", "appointment types bookable online only");
  assert.ok(!r.json.connection_token.includes(PASSWORD) && !r.json.connection_token.includes("frontdesk"));
  const issue = t.mb.calls.find((c) => c.path === "/usertoken/issue")!;
  assert.deepEqual([issue.method, issue.headers["Api-Key"], issue.headers.SiteId, issue.body], ["POST", API_KEY, "-99", { Username: "frontdesk", Password: PASSWORD }]);
  const site = t.mb.calls.find((c) => c.path === "/site/sites")!;
  assert.match(site.headers.Authorization, /^Bearer [0-9a-f]{32}$/);
  assert.equal(site.query["request.siteIds"], "-99");
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Mindbody: Lotus Med Spa (3 session types)", services: 3, billing: { state: "free" } });
  assert.equal(t.mb.calls.filter((c) => c.path === "/usertoken/issue").length, 1, "the user token is used again until it expires");
});

test("connect refuses a wrong login, a site that has not activated the integration, and fields that cannot be right before calling Mindbody", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const wrong = await connect({ ...FIELDS, password: "not-it" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error.message, /refused this staff login, or this site has not activated/);
  t.mb.state.sitesActivated.clear();
  assert.equal((await connect(FIELDS)).status, 400, "403 from Mindbody: not activated");
  t.mb.state.sitesActivated.add("-99");
  const calls = t.mb.calls.length;
  for (const fields of [{}, { ...FIELDS, site_id: "lotus" }, { ...FIELDS, username: "" }, { ...FIELDS, password: "" }, { ...FIELDS, time_zone: "Pacific" }, { ...FIELDS, location_id: "one" }, { ...FIELDS, session_types: "101;drop" }, { ...FIELDS, confirmation: "maybe" }])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.mb.calls.length, calls, "nothing sent to Mindbody for a field that cannot be right");
  assert.equal((await connect({ ...FIELDS, location_id: "7" })).status, 400, "a location the site does not have");
  assert.equal((await connect({ ...FIELDS, session_types: "101,104" })).status, 400, "104 is not bookable online");
  assert.equal((await connect({ ...FIELDS, session_types: "201" })).status, 400, "201 is a class");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401, "BizPlug's signature is required");
});

test("connect: a site with several locations needs location_id; a site time zone Mindbody gives in another form needs time_zone", async () => {
  const t = instance();
  t.mb.state.locations.push({ ...t.mb.state.locations[0], Id: 2, Name: "Uptown" });
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /2 locations: give location_id \(1 Downtown, 2 Uptown\)/);
  const token = await t.connect({ location_id: "2", session_types: "101, 102" });
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.name, "Lotus Med Spa, Uptown");
  assert.deepEqual((await t.bizplug.call("GET", "/v1/services", { token })).json.services.map((s: { id: string }) => s.id), ["101", "102"]);
  t.mb.state.site.TimeZone = "Somewhere/Else Time";
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, location_id: "1" } } })).status, 400);
  const own = await t.connect({ location_id: "1", time_zone: "America/Denver" });
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token: own })).json.timezone, "America/Denver");
});

test("a login Mindbody stops accepting asks for a reconnect; an expired user token is issued again once; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.mb.state.tokens.clear();
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200, "a refused token: issued again");
  assert.equal(t.mb.calls.filter((c) => c.path === "/usertoken/issue").length, 2);
  t.mb.state.tokens.clear();
  t.mb.state.password = "changed";
  t.time.advance(61_000);
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.mb.state.password = PASSWORD;
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
