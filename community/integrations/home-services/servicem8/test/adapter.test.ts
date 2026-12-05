/**
 * What the adapter promises BizPlug, and what it must never do, checked against the ServiceM8 stand-in
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { mapCatalog } from "../src/catalog.ts";
import { stateOf } from "../src/app.ts";
import { uuidFrom } from "../src/system.ts";
import { ADDRESS, CUSTOMER, FIELDS, ID, JOB, JOB_TOTAL, KEY, fakeSystem, makeApp } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed estimate for `job`, and the body /v1/request takes for it. */
async function estimateFor(app: App, token: string, job: Record<string, unknown> = JOB) {
  const r = await app.bizplug.call("POST", "/v1/estimate", { token, body: job });
  assert.equal(r.status, 200, r.text);
  const body = (more: Record<string, unknown> = {}) => ({ method: "host_confirms", offer: r.json.offer?.signature.jws, ...job, customer: CUSTOMER, address: ADDRESS, description: "Two storeys.", ...more });
  return { answer: r.json, offer: r.json.offer?.offer, body };
}

test("connect: the key is checked with ServiceM8 in X-API-Key, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "ServiceM8: Bright Windows (5 services)");
  const token = r.json.connection_token as string;
  assert.match(token, /^sm8_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  assert.deepEqual(app.system.to("/vendor.json").map((c) => c.key), [KEY]);
  assert.equal(app.system.to("/material.json")[0].query.get("$filter"), "active eq 1");
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "ServiceM8: Bright Windows (5 services)", services: 5, billing: { state: "free" } });

  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }, { api_key: KEY, postal_codes: "not a code!" }]) {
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

test("location and services: the account, the area given at connect, and each material's price in minor units", async () => {
  const app = makeApp();
  const token = await app.connect();
  const loc = await app.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(loc.json, { id: "a9d3e2c0-1111-4c2b-8000-00000000c042", name: "Bright Windows", currency: "USD", timezone: "America/Chicago", website: "https://brightwindows.example/", service_area: { postal_codes: ["78701", "787*"] }, methods: ["host_confirms"], visits: true });
  const s = await app.bizplug.call("GET", "/v1/services", { token });
  assert.equal(s.json.currency, "USD");
  assert.equal(s.json.prices_include_tax, false);
  assert.deepEqual(s.json.services.map((x: { name: string }) => x.name), ["Deep clean, 3 bedrooms", "Gutter cleaning", "Oven clean", "Roof moss removal", "Window cleaning per window"]);
  const byId = Object.fromEntries(s.json.services.map((x: { id: string }) => [x.id, x]));
  assert.deepEqual(byId[ID.windows].price, { model: "per_unit", amount: 600, unit: "window" });
  assert.deepEqual(byId[ID.windows].add_ons, [{ id: ID.screens, name: "Screen washing", price: { model: "fixed", amount: 2500 } }]);
  assert.deepEqual(byId[ID.gutters].price, { model: "from", amount: 12900 });
  assert.equal(byId[ID.gutters].description, "From 129.00; final price by length.", "plain text, never HTML");
  assert.deepEqual(byId[ID.deepClean].price, { model: "fixed", amount: 25050 });
  assert.deepEqual(byId[ID.roofMoss].price, { model: "on_request", amount: null }, "a price of 0");
  assert.deepEqual(byId[ID.oven].price, { model: "on_request", amount: null }, "a price on the other tax basis is never converted");
  assert.equal(byId[ID.guard], undefined, "stock items are left out");
  assert.equal(byId[ID.old], undefined, "inactive materials are left out");
});

test("catalog: prices ServiceM8 cannot state exactly are on request; the tax basis follows most priced materials", () => {
  const m = (uuid: string, price: unknown, inc = false) => ({ uuid, name: `Item ${uuid}`, price, price_includes_taxes: inc, item_is_inventoried: false });
  const c = mapCatalog([m("a", "10.005"), m("b", "12.00", true), m("c", "8.00", true), m("d", ""), m("e", "5.00")], "EUR");
  assert.equal(c.taxIncluded, true);
  const price = Object.fromEntries(c.services.map((s) => [s.id, s.price]));
  assert.deepEqual(price, { a: { model: "on_request", amount: null }, b: { model: "fixed", amount: 1200 }, c: { model: "fixed", amount: 800 }, d: { model: "on_request", amount: null }, e: { model: "on_request", amount: null } });
});

test("materials are read page by page with ServiceM8's cursor", async () => {
  const system = fakeSystem({ pageSize: 4 });
  const app = makeApp({ system });
  const token = await app.connect();
  assert.deepEqual(system.to("/material.json").map((c) => c.query.get("cursor")), ["-1", ID.roofMoss]);
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token })).json.services.length, 5);
});

test("estimate: a signed offer with lines and a total, or needs a visit, or what cannot be asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { answer, offer } = await estimateFor(app, token);
  assert.equal(answer.state, "estimate");
  assert.deepEqual(payloadOf(answer.offer.signature.jws), offer, "the signature covers the offer as sent");
  assert.deepEqual({ total: offer.price.total, basis: offer.price.basis, tax_included: offer.price.tax_included }, { total: JOB_TOTAL, basis: "from", tax_included: false });
  assert.deepEqual(offer.lines.map((l: { service: string; total: number }) => [l.service, l.total]), [[ID.windows, 13300], [ID.gutters, 12900]]);
  assert.equal(offer.estimate.binding, false);
  assert.ok(Date.parse(offer.valid_until) - Date.parse(offer.generated_at) <= 15 * 60_000);

  const visit = await app.bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: ID.roofMoss }], postal_code: "78704" } });
  assert.equal(visit.json.state, "needs_visit");
  assert.deepEqual(visit.json.offer.offer.estimate.services, [ID.roofMoss]);

  const out = await app.bizplug.call("POST", "/v1/estimate", { token, body: { ...JOB, postal_code: "10001" } });
  assert.deepEqual(out.json, { state: "unavailable", problems: [{ reason: "outside_service_area" }] });
  const unknown = await app.bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: ID.guard }], postal_code: "78704" } });
  assert.equal(unknown.json.problems[0].reason, "unknown_service");
  assert.equal((await app.bizplug.call("POST", "/v1/estimate", { token, body: { items: [] } })).status, 400);
});

test("request: one estimate makes one ServiceM8 job in the Quote stage, with its client, contact and lines", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: body({ book_visit: { start: "2027-03-03T15:00:00Z" } }) });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.deepEqual(r.json.visit, { state: "requested", start: "2027-03-03T15:00:00Z" });
  const again = await app.bizplug.call("POST", "/v1/request", { token, body: body({ book_visit: { start: "2027-03-03T15:00:00Z" } }) });
  assert.equal(again.json.id, r.json.id);
  assert.equal(app.system.jobs.size, 1);

  const job = [...app.system.jobs.values()][0];
  assert.equal(job.status, "Quote");
  assert.equal(job.job_address, "4 Elm St, Austin, TX 78704, US");
  const client = app.system.clients.get(job.company_uuid as string);
  assert.equal(client?.name, "Ana Silva");
  assert.deepEqual(app.system.contacts.map((c) => [c.first, c.last, c.email, c.type]), [["Ana", "Silva", "ana@example.com", "BILLING"]]);
  assert.deepEqual(app.system.jobContacts.map((c) => [c.job_uuid, c.email, c.mobile, c.type]), [[job.uuid, "ana@example.com", "+1 512 555 0199", "JOB"]]);
  assert.deepEqual(app.system.jobMaterials.map((m) => [m.material_uuid, m.quantity, m.price]), [[ID.windows, "18", "6.00"], [ID.screens, "1", "25.00"], [ID.gutters, "1", "129.00"]]);
  const text = job.job_description as string;
  assert.match(text, /Window cleaning per window x 18 \(with Screen washing\)/);
  assert.match(text, /Estimate: from 262\.00 USD before tax/);
  assert.match(text, /In the customer's words:\nTwo storeys\./);
  assert.match(text, /assessment visit at 2027-03-03T15:00:00Z/);

  // A second request from the same customer finds the client by email instead of making another.
  const second = await estimateFor(app, token, { items: [{ service: ID.deepClean }], postal_code: "78704" });
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: second.body() })).status, 200);
  assert.equal(app.system.clients.size, 1);
  assert.equal(app.system.to("/companycontact.json").at(-1)?.query.get("$filter"), "email eq 'ana@example.com' and active eq 1");

  // The job sent must be the one estimated, with an address; another connection's offer opens nothing.
  const other = await estimateFor(app, token, { items: [{ service: ID.deepClean }], postal_code: "78704" });
  for (const wrong of [other.body({ items: [{ service: ID.gutters }] }), other.body({ address: undefined }), other.body({ method: "bizplug_checkout" }), other.body({ offer: "x.y.z" })]) {
    assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: wrong })).status, 400, JSON.stringify(wrong).slice(0, 80));
  }
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token: await app.connect(), body: other.body() })).status, 400, "another connection");
  assert.equal(app.system.jobs.size, 2);
});

test("request: when ServiceM8 did not answer, a retry finds the job by its uuid and makes no second one", async () => {
  let drop = true;
  const system = fakeSystem();
  const real = system.fetch;
  const app = makeApp({ system: { ...system, fetch: async (url, init) => {
    const res = await real(url, init);
    if (drop && init.method === "POST" && url.endsWith("/job.json")) {
      drop = false;
      return new Response("Bad gateway", { status: 502 });
    }
    return res;
  } } });
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: body() })).status, 503);
  assert.equal(system.jobs.size, 1, "ServiceM8 made it, but its answer was lost");
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: body() })).status, 503, "held while it is not known");
  app.time.advance(2 * 60_000 + 1);
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: body() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(system.jobs.size, 1, "found by its uuid, not made again");
  assert.equal(system.to("/job.json").filter((c) => c.method === "POST").length, 1);
});

test("request: a service no longer offered, or a price changed, sends nothing (409); an expired estimate is refused", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  app.system.materials[2].price = "139.00";
  const changed = await app.bizplug.call("POST", "/v1/request", { token, body: body() });
  assert.equal(changed.status, 409);
  assert.equal(changed.json.error.code, "unavailable");
  app.system.materials[2].price = "129.00";
  app.system.materials[0].active = 0;
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: body() })).status, 409);
  app.system.materials[0].active = 1;
  app.time.advance(11 * 60_000);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: body() })).status, 400);
  assert.equal(app.system.jobs.size, 0);
});

test("state and withdraw: the job's stage in quote/1's words; withdrawn (archived) only while nothing was sent or booked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { body } = await estimateFor(app, token);
  const id = (await app.bizplug.call("POST", "/v1/request", { token, body: body() })).json.id as string;
  assert.deepEqual((await app.bizplug.call("GET", `/v1/request/${id}`, { token })).json, { id, state: "requested" });

  const job = [...app.system.jobs.values()][0];
  job.quote_sent = 1;
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token })).json.state, "quoted");
  assert.equal((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).status, 409);

  job.quote_sent = 0;
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).json, { state: "cancelled" });
  assert.equal(job.active, 0, "ServiceM8's delete archives the job");
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).json, { state: "cancelled" }, "already withdrawn");
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token })).json.state, "cancelled");

  // Nobody else's token opens it, and an id this adapter did not make is unknown.
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token: await app.connect() })).status, 404);
  assert.equal((await app.bizplug.call("GET", `/v1/request/${job.uuid}`, { token })).status, 404);
});

test("state mapping", () => {
  const j = (status: string, more: Partial<{ active: boolean; quoteSent: boolean; scheduled: boolean }> = {}) => ({ uuid: "u", status: status as "Quote", active: true, quoteSent: false, scheduled: false, ...more });
  assert.equal(stateOf(j("Quote"), false), "requested");
  assert.equal(stateOf(j("Quote", { scheduled: true }), false), "scheduled");
  assert.equal(stateOf(j("Quote", { quoteSent: true }), false), "quoted");
  assert.equal(stateOf(j("Work Order"), false), "accepted");
  assert.equal(stateOf(j("Work Order", { scheduled: true }), false), "scheduled");
  assert.equal(stateOf(j("Completed"), false), "completed");
  assert.equal(stateOf(j("Unsuccessful"), false), "declined");
  assert.equal(stateOf(j("Quote", { active: false }), false), "declined", "archived by the business");
  assert.equal(stateOf(j("Quote", { active: false }), true), "cancelled", "withdrawn by the customer here");
  assert.match(uuidFrom("x"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("ServiceM8's failures: a revoked key is 401, an outage or the request limit is 503, and nothing is guessed", async () => {
  let answer: Response | undefined;
  const system = fakeSystem({ on: () => answer?.clone() });
  const app = makeApp({ system });
  const token = await app.connect();
  answer = new Response("oops", { status: 502 });
  app.time.advance(61_000);
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token })).status, 503);
  answer = new Response("Number of allowed API requests per minute exceeded", { status: 429 });
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token })).status, 503);
  answer = new Response(JSON.stringify({ not: "an array" }), { status: 200 });
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token })).status, 503);
  answer = undefined;
  system.revoke(KEY);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
});

test("disconnect: the token opens nothing afterwards", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 401);
});
