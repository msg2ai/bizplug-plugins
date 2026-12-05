/** Connecting: the business's own client ID and secret, checked with Vagaro, sealed in the token and nowhere else. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUSINESS, CLIENT_ID, FIELDS, MULTI_ID, OTHER_BUSINESS, SECRET, makeApp } from "./helpers.ts";
import { SCOPE } from "../src/vagaro.ts";

test("connect: the credentials are checked with Vagaro, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Vagaro: Vagaro Salon & Spa (3 services)");
  const token = r.json.connection_token as string;
  assert.match(token, /^vag_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(SECRET) && !token.includes(CLIENT_ID), "sealed, not readable");
  const minted = app.system.calls.find((c) => c.path.endsWith("/merchants/generate-access-token"))!;
  assert.deepEqual([minted.path, minted.body], ["/us04/api/v2/merchants/generate-access-token", { clientId: CLIENT_ID, clientSecretKey: SECRET, scope: SCOPE }]);
  assert.equal(SCOPE, "read access");
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Vagaro: Vagaro Salon & Spa (3 services)", services: 3, billing: { state: "free" } });
});

test("connect: what is wrong is said, and nothing is handed out", async () => {
  const app = makeApp();
  const cases: Record<string, string>[] = [
    {},
    { ...FIELDS, client_secret: "wrong-secret-000" },
    { ...FIELDS, client_id: "nobody-knows" },
    { ...FIELDS, region: "../us04" },
    { ...FIELDS, region: "" },
    { ...FIELDS, timezone: "Mars/Olympus" },
    { ...FIELDS, timezone: "" },
    { ...FIELDS, client_secret: "bad secret\n" },
    { ...FIELDS, booking_url: "http://www.vagaro.com/vsalonspa" },
    { ...FIELDS, business_id: "not-mine" },
  ];
  for (const fields of cases) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
  }
});

test("connect: credentials that open several locations need business_id, one connection per location", async () => {
  const app = makeApp();
  const multi = { ...FIELDS, client_id: MULTI_ID };
  const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields: multi } });
  assert.equal(no.status, 400);
  assert.match(no.json.error.message, /2 locations: give business_id/);
  const token = await app.connect({ ...multi, business_id: OTHER_BUSINESS });
  const loc = await app.bizplug.call("GET", "/v1/location", { token });
  assert.equal(loc.json.name, "Pleasanton Med Spa");
  assert.equal(loc.json.booking_url, "https://www.vagaro.com/pleasmedspa");
  const services = app.system.calls.filter((c) => c.path.endsWith("/services"));
  assert.ok(services.every((c) => c.body.businessId === OTHER_BUSINESS && c.query.get("pageSize") === "100"));
  assert.ok(!app.system.calls.some((c) => c.body.businessId === BUSINESS && c.path.endsWith("/services")));
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/services")).status, 401, "no token");
});

test("an access token Vagaro stops taking is minted again once; credentials it no longer takes mean connect again (401)", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.system.expire();
  const again = await app.bizplug.call("GET", "/v1/location", { token });
  assert.equal(again.status, 200, again.text);
  app.system.expire();
  app.system.revoke(CLIENT_ID);
  const gone = await app.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
});

test("Vagaro's rate limit and its outages are 503, never a guess", async () => {
  let answer: Response | undefined;
  const { fakeVagaro } = await import("./helpers.ts");
  const app = makeApp({ system: fakeVagaro({ on: (c) => (c.path.endsWith("/locations") ? answer : undefined) }) });
  const token = await app.connect();
  answer = new Response(JSON.stringify({ status: 429, responseCode: 1038, message: "Rate limit exceeded. Please try again later." }), { status: 429 });
  const limited = await app.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual([limited.status, limited.json.error.code], [503, "upstream_unavailable"]);
  answer = new Response("<html>oops</html>", { status: 200 });
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 503);
  answer = new Response(JSON.stringify({ status: 200, data: { locations: "nope" } }), { status: 200 });
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 503);
});
