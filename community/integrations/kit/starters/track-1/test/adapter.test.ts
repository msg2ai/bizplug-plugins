/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every
 * call here is signed the way BizPlug signs it. Keep these when you change the adapter for your system: most of them
 * are about track/1, not about Starter Members.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_FOUND } from "../../../src/index.ts";
import { KEY, fakeSystem, makeApp, request } from "./helpers.ts";

const lookup = (reference: string, email: string) => ({ body: { reference, verifier: { email } } });

test("connect: the key is checked with the system, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter Members: Harbour Chamber of Commerce");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.system.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Starter Members: Harbour Chamber of Commerce", billing: { state: "free" } });
  assert.equal(app.system.calls.length, asked);

  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("BizPlug's signature is required on every call, reads included", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/organization", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, signature: false, ...lookup("1001", "ops@acme.example") })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/organization")).status, 401, "no token");
});

test("organization: levels with published dues in minor units, and what can be asked for", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/organization", { token: await app.connect() });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.levels, [
    { id: "corporate", name: "Corporate", description: "50 staff or more.", dues: { amount: 450000, currency: "QAR", period: "yearly" }, open_to_applications: false },
    { id: "small", name: "Small business", description: "Up to 49 staff.", dues: { amount: 180050, currency: "QAR", period: "yearly" }, open_to_applications: true },
  ]);
  assert.deepEqual(r.json.request_kinds.map((k: { id: string }) => k.id), ["membership_application", "enquiry"]);
  assert.deepEqual(r.json.lookup.verifiers, ["email"]);
  assert.equal(r.json.website, "https://harbourchamber.example/");
});

test("directory: listed members only, public fields only, opaque ids, search and categories", async () => {
  const app = makeApp();
  const token = await app.connect();
  const all = await app.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(all.json.listings.map((l: { name: string }) => l.name), ["Acme Trading", "Dune Design"]);
  const acme = all.json.listings[0];
  assert.equal(acme.description, "Freight forwarding across the Gulf.");
  assert.equal(acme.email, "info@acme.example");
  assert.match(acme.id, /^m_/);
  assert.ok(!all.text.includes("1001") && !all.text.includes("ops@acme.example") && !all.text.includes("Hidden"));
  assert.equal(all.json.listings[1].website, undefined, "an http website is not passed on");
  assert.deepEqual(all.json.categories, [{ id: "logistics", label: "Logistics", count: 1 }, { id: "design", label: "Design", count: 1 }]);

  const q = await app.bizplug.call("GET", "/v1/directory?q=freight", { token });
  assert.deepEqual(q.json.listings.map((l: { name: string }) => l.name), ["Acme Trading"]);
  const c = await app.bizplug.call("GET", "/v1/directory?category=design", { token });
  assert.deepEqual(c.json.listings.map((l: { name: string }) => l.name), ["Dune Design"]);
  assert.equal((await app.bizplug.call("GET", "/v1/directory?page=99", { token })).status, 400);
});

test("lookup: a membership's state by its number and email; every miss is the same answer", async () => {
  const app = makeApp();
  const token = await app.connect();
  const found = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", "OPS@acme.example ") });
  assert.deepEqual(found.json, { found: true, kind: "membership", reference: "1001", state: "active", level: "Corporate", renewal_due: "2027-06-30" });
  const lapsed = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1002", "hello@dune.example") });
  assert.equal(lapsed.json.state, "lapsed");

  const wrong = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", "guess@else.example") });
  const unknown = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("9999", "ops@acme.example") });
  assert.equal(wrong.text, JSON.stringify(NOT_FOUND));
  assert.equal(unknown.text, wrong.text);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1001" } })).status, 400);
});

test("lookup: five tries of one reference, then not found even with the right email, without asking the system", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (let i = 0; i < 4; i++) await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", `guess${i}@else.example`) });
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", "ops@acme.example") })).json.found, true);
  const asked = app.system.to("/v1/members/").length;
  const sixth = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", "ops@acme.example") });
  assert.equal(sixth.text, JSON.stringify(NOT_FOUND));
  assert.equal(app.system.to("/v1/members/").length, asked);
  app.time.advance(15 * 60_000);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", "ops@acme.example") })).json.found, true);
});

test("request: one request id makes one application, its state, and withdrawing it", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "received");
  assert.equal(r.json.kind, "membership_application");
  assert.match(r.json.id, /^[A-Za-z0-9_-]{1,128}$/);
  const again = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.deepEqual(again.json, r.json);
  assert.equal(app.system.applications.size, 1, "the same request id twice is one application");
  const [made] = app.system.applications.values();
  assert.equal(made.plan, "small");

  const s = await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token });
  assert.deepEqual(s.json, { id: r.json.id, state: "received" });
  made.status = "in_review";
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "under_review");

  const w = await app.bizplug.call("DELETE", `/v1/request/${r.json.id}`, { token });
  assert.deepEqual(w.json, { state: "withdrawn" });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${r.json.id}`, { token })).json, { state: "withdrawn" }, "idempotent");
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "withdrawn");
});

test("request: an enquiry needs no level; a closed level, an unknown kind or a missing field is refused", async () => {
  const app = makeApp();
  const token = await app.connect();
  const e = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0002abcd", kind: "enquiry", level: undefined }) });
  assert.equal(e.json.kind, "enquiry");
  for (const over of [{ level: "corporate" }, { level: undefined }, { kind: "volunteer_signup" }, { method: "bizplug_checkout" }, { request_id: "short" }, { customer: { name: "Sara" } }]) {
    const no = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0003abcd", ...over }) });
    assert.equal(no.status, 400, JSON.stringify(over));
  }
  assert.equal(app.system.applications.size, 1);
});

test("request: a decided one cannot be withdrawn; a request id opens only on its own connection", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  [...app.system.applications.values()][0].status = "accepted";
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "approved");
  const no = await app.bizplug.call("DELETE", `/v1/request/${r.json.id}`, { token });
  assert.equal(no.status, 409);
  assert.equal(no.json.error.code, "unavailable");

  const other = await app.connect();
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/request/not-an-id-of-ours-at-all", { token })).status, 404);
});

test("request: when the system's answer is lost the request id is held, and a refusal gives it back", async () => {
  let fail: number | "drop" | null = "drop";
  const system = fakeSystem({ on: (c) => (c.path === "/v1/applications" && fail === "drop" ? Promise.reject(new TypeError("connection reset")) : c.path === "/v1/applications" && typeof fail === "number" ? new Response("{}", { status: fail }) : undefined) });
  const app = makeApp({ system });
  const token = await app.connect();
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).status, 503);
  fail = null;
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).status, 503, "held: it may have been made");
  app.time.advance(2 * 60_000 + 1);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).status, 200);

  fail = 409;
  const closed = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0009abcd" }) });
  assert.equal(closed.status, 409);
  fail = null;
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0009abcd" }) })).status, 200, "nothing was made: tried again");
});

test("a key the system stopped taking ends the connection; disconnecting ends the token", async () => {
  const app = makeApp();
  const token = await app.connect();
  await app.bizplug.call("DELETE", "/v1/connect", { token });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);

  const second = makeApp();
  const t2 = await second.connect();
  second.system.revoke(KEY);
  second.time.advance(61_000);
  assert.equal((await second.bizplug.call("GET", "/v1/status", { token: t2 })).status, 401);
});
