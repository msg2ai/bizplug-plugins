/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every
 * call here is signed the way BizPlug signs it. Keep these when you change the adapter for your system: most of
 * them are about quote/1, not about Starter Jobs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../src/index.ts";
import { ADDRESS, CUSTOMER, FIELDS, JOB, JOB_TOTAL, KEY, fakeSystem, makeApp } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed estimate for `job`, and the body /v1/request takes for it. */
async function estimateFor(app: App, token: string, job: Record<string, unknown> = JOB) {
  const r = await app.bizplug.call("POST", "/v1/estimate", { token, body: job });
  assert.equal(r.status, 200, r.text);
  const body = (more: Record<string, unknown> = {}) => ({ method: "host_confirms", offer: r.json.offer?.signature.jws, ...job, customer: CUSTOMER, address: ADDRESS, description: "Two storeys.", ...more });
  return { answer: r.json, offer: r.json.offer?.offer, body };
}

test("connect: the key is checked with the system, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter Jobs: Bright Windows (5 services)");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Starter Jobs: Bright Windows (5 services)", services: 5, billing: { state: "free" } });

  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
  const huf = makeApp({ system: fakeSystem({ currency: "HUF" }) });
  assert.match((await huf.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).json.error.message, /HUF/);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/services")).status, 401, "no token");
});

test("location and services: the business, its area, and each service's price in minor units", async () => {
  const app = makeApp();
  const token = await app.connect();
  const loc = await app.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(loc.json, { id: "co_42", name: "Bright Windows", currency: "USD", timezone: "America/Chicago", phone: "+1 512 555 0100", service_area: { postal_codes: ["78701", "787*"] }, methods: ["host_confirms"], visits: true });
  const s = await app.bizplug.call("GET", "/v1/services", { token });
  assert.equal(s.json.currency, "USD");
  assert.equal(s.json.prices_include_tax, false);
  const byId = Object.fromEntries(s.json.services.map((x: { id: string }) => [x.id, x]));
  assert.deepEqual(byId.windows.price, { model: "per_unit", amount: 600, unit: "window", min_quantity: 5, max_quantity: 200 });
  assert.deepEqual(byId.windows.add_ons, [{ id: "screens", name: "Screen washing", price: { model: "fixed", amount: 2500 } }]);
  assert.deepEqual(byId.gutters.price, { model: "from", amount: 12900 });
  assert.equal(byId.gutters.description, "Final price by length.", "plain text, never HTML");
  assert.deepEqual(byId["deep-clean"].price, { model: "fixed", amount: 25050 });
  assert.deepEqual(byId["roof-moss"].price, { model: "on_request", amount: null });
  assert.equal(byId.old.available, false);
});

test("estimate: a signed offer with lines and a total, or needs a visit, or what cannot be asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { answer, offer } = await estimateFor(app, token);
  assert.equal(answer.state, "estimate");
  assert.deepEqual(payloadOf(answer.offer.signature.jws), offer, "the signature covers the offer as sent");
  assert.deepEqual({ total: offer.price.total, basis: offer.price.basis, taxes_extra: offer.price.taxes_extra }, { total: JOB_TOTAL, basis: "from", taxes_extra: true });
  assert.deepEqual(offer.lines.map((l: { service: string; total: number }) => [l.service, l.total]), [["windows", 13300], ["gutters", 12900]]);
  assert.equal(offer.estimate.binding, false);

  const visit = await app.bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: "roof-moss" }], postal_code: "78704" } });
  assert.equal(visit.json.state, "needs_visit");
  assert.deepEqual(visit.json.offer.offer.estimate.services, ["roof-moss"]);

  const out = await app.bizplug.call("POST", "/v1/estimate", { token, body: { ...JOB, postal_code: "10001" } });
  assert.deepEqual(out.json, { state: "unavailable", problems: [{ reason: "outside_service_area" }] });
  const few = await app.bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: "windows", quantity: 2 }], postal_code: "78704" } });
  assert.equal(few.json.problems[0].reason, "quantity_out_of_range");
  assert.equal((await app.bizplug.call("POST", "/v1/estimate", { token, body: { items: [] } })).status, 400);
});

test("request: one estimate sends one lead, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: body({ book_visit: { start: "2027-03-03T15:00:00Z" } }) });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.deepEqual(r.json.visit, { state: "requested", start: "2027-03-03T15:00:00Z" });
  const again = await app.bizplug.call("POST", "/v1/request", { token, body: body({ book_visit: { start: "2027-03-03T15:00:00Z" } }) });
  assert.equal(again.json.id, r.json.id);
  assert.equal(app.system.leads.size, 1);
  const lead = [...app.system.leads.values()][0];
  assert.equal((lead.body.customer as { email: string }).email, CUSTOMER.email);
  assert.match(lead.body.estimate_note as string, /^From 262\.00 USD before tax/);

  // The job sent must be the one estimated, with an address; another adapter's or connection's offer opens nothing.
  const other = await estimateFor(app, token, { items: [{ service: "deep-clean" }], postal_code: "78704" });
  for (const wrong of [other.body({ items: [{ service: "gutters" }] }), other.body({ address: undefined }), other.body({ method: "bizplug_checkout" }), other.body({ offer: "x.y.z" })]) {
    assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: wrong })).status, 400, JSON.stringify(wrong).slice(0, 80));
  }
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token: await app.connect(), body: other.body() })).status, 400, "another connection");
  assert.equal(app.system.leads.size, 1);
});

test("request: a service no longer offered, or a price changed, sends nothing (409); an expired estimate is refused", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  app.system.services[1].price = 139;
  const changed = await app.bizplug.call("POST", "/v1/request", { token, body: body() });
  assert.equal(changed.status, 409);
  assert.equal(changed.json.error.code, "unavailable");
  app.system.services[1].price = 129;
  app.time.advance(11 * 60_000);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: body() })).status, 400);
  assert.equal(app.system.leads.size, 0);
});

test("state and withdraw: the lead's status in quote/1's words; withdrawn only while new", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  const id = (await app.bizplug.call("POST", "/v1/request", { token, body: body() })).json.id as string;
  const state = await app.bizplug.call("GET", `/v1/request/${id}`, { token });
  assert.deepEqual(state.json, { id, state: "requested", updated_at: "2027-03-01T15:00:00Z" });

  const lead = [...app.system.leads.values()][0];
  lead.status = "quoted";
  lead.quote_total = 310;
  assert.deepEqual((await app.bizplug.call("GET", `/v1/request/${id}`, { token })).json.quote, { total: 31000, currency: "USD" });
  assert.equal((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).status, 409);

  lead.status = "new";
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).json, { state: "cancelled" });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).json, { state: "cancelled" }, "already withdrawn");
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token })).json.state, "cancelled");

  // Nobody else's token opens it, and an id this adapter did not make is unknown.
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token: await app.connect() })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/request/L1001", { token })).status, 404);
});

test("the system's failures: a revoked key is 401, an outage is 503, and nothing is guessed", async () => {
  let down = false;
  const system = fakeSystem({ now: () => Date.parse("2027-03-01T15:00:00Z"), on: () => (down ? new Response("oops", { status: 502 }) : undefined) });
  const app = makeApp({ system });
  const token = await app.connect();
  down = true;
  app.time.advance(61_000);
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token })).status, 503);
  down = false;
  system.revoke(KEY);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
});

test("disconnect: the token opens nothing afterwards", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 401);
});
