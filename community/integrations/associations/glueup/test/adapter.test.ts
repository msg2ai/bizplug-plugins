/**
 * What the Glue Up adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { FIELDS, LIST_ID, PRIVATE_KEY, fakeGlueUp, makeApp, request } from "./helpers.ts";

const lookup = (reference: string, email: string) => ({ body: { reference, verifier: { email } } });

test("connect: keys, organization and server are checked with Glue Up; every call is signed", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Glue Up: Harbour Chamber of Commerce");
  assert.match(r.json.connection_token, /^glu_[A-Za-z0-9_-]+$/);
  assert.ok(!r.json.connection_token.includes(PRIVATE_KEY));
  assert.ok(app.system.calls.every((c) => c.signed && c.org === "533"));

  const bad = [
    { ...FIELDS, private_key: "wrong" },
    { ...FIELDS, organization_id: "999" },
    { ...FIELDS, organization_id: "abc" },
    { ...FIELDS, region: "mars" },
    { ...FIELDS, organization_name: "" },
    { ...FIELDS, enquiry_list_id: "x" },
    { ...FIELDS, public_key: "" },
  ];
  for (const fields of bad) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
  }
});

test("a server other than the global one is used when the organization is on it", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, region: "cn" } } });
  assert.equal(r.status, 400, "the stand-in answers only the global server");
  assert.ok(app.system.calls.at(-1)!.path.includes("corporateMemberships"));
});

test("organization: an enquiry only when a list is set; directory and events", async () => {
  const app = makeApp();
  const with_ = await app.bizplug.call("GET", "/v1/organization", { token: await app.connect() });
  assert.deepEqual(with_.json.request_kinds, [{ id: "enquiry", label: "Enquiry", needs_level: false }]);
  assert.equal(with_.json.directory, true);
  assert.equal(with_.json.events, true);
  const without = await app.bizplug.call("GET", "/v1/organization", { token: await app.connect({ enquiry_list_id: "" }) });
  assert.deepEqual(without.json.request_kinds, []);
});

test("directory: active companies by name only, opaque ids, search", async () => {
  const app = makeApp();
  const token = await app.connect();
  const all = await app.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(all.json.listings.map((l: { name: string }) => l.name), ["Acme Trading", "Dune Design", "Gulf Logistics"]);
  assert.deepEqual(Object.keys(all.json.listings[0]).sort(), ["id", "name"]);
  assert.ok(!all.text.includes("9001") && !all.text.includes("501"));
  const q = await app.bizplug.call("GET", "/v1/directory?q=gulf", { token });
  assert.deepEqual(q.json.listings.map((l: { name: string }) => l.name), ["Gulf Logistics"]);
  const c = await app.bizplug.call("GET", "/v1/directory?category=logistics", { token });
  assert.equal(c.json.total, 0);
});

test("events: published public events that have not ended, soonest first", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/events", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.events, [
    { id: "301", name: "Breakfast briefing", start: "2027-03-10T04:30:00.000Z", end: "2027-03-10T06:00:00.000Z", location: "Harbour Hotel, Doha", registration_open: true },
    { id: "302", name: "Trade mission debrief", start: "2027-04-02T14:00:00Z", end: "2027-04-02T16:00:00Z", location: "Chamber House, Doha", registration_open: true },
  ]);
  const asked = app.system.to("/event/list")[0].body!;
  assert.deepEqual(asked.filter, [{ projection: "published", operator: "eq", values: [true] }, { projection: "openToPublic", operator: "eq", values: [true] }]);
});

test("lookup: a member by ID and the email on record; every miss is the same answer", async () => {
  const app = makeApp();
  const token = await app.connect();
  const found = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1001", "OPS@acme.example") });
  assert.deepEqual(found.json, { found: true, kind: "membership", reference: "1001", state: "active", level: "Corporate" });
  assert.ok(!found.text.includes("ops@") && !found.text.includes("4400"));
  for (const m of [lookup("1001", "guess@else.example"), lookup("1002", "ops@acme.example"), lookup("ACME-1", "ops@acme.example")]) {
    const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...m });
    assert.equal(r.text, JSON.stringify(NOT_FOUND), JSON.stringify(m));
  }
});

test("lookup: a member Glue Up answers 400 for is a miss too", async () => {
  const app = makeApp({ system: fakeGlueUp({ missingMember: 400 }) });
  const token = await app.connect();
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("1002", "a@b.example") })).text, JSON.stringify(NOT_FOUND));
});

test("request: an enquiry goes to the chosen list with the message as a note; one request id makes one", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "received");
  assert.equal(app.system.subscriptions.length, 1);
  const s = app.system.subscriptions[0];
  assert.equal(s.givenName, "Sara");
  assert.equal(s.familyName, "Khan");
  assert.deepEqual(s.emailAddress, { value: "sara@newco.example" });
  assert.equal(String(s.listId), LIST_ID);
  assert.equal(s.organizationId, 533);
  assert.match((s.notes as { note: string }[])[0].note, /^Joining as a small business\n\nWe are a 12-person/);

  const again = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(again.json.id, r.json.id);
  assert.equal(app.system.subscriptions.length, 1);

  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "received");
  const w = await app.bizplug.call("DELETE", `/v1/request/${r.json.id}`, { token });
  assert.equal(w.status, 409);
});

test("request: without an enquiry list the organization takes none", async () => {
  const app = makeApp();
  const token = await app.connect({ enquiry_list_id: "" });
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(r.status, 409);
  assert.equal(app.system.subscriptions.length, 0);
});

test("a request id from another connection opens nothing", async () => {
  const app = makeApp();
  const one = await app.connect();
  const two = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token: one, body: request() });
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token: two })).status, 404);
});

test("keys Glue Up stops accepting ask the organization to connect again", async () => {
  let revoked = false;
  const app = makeApp({ system: fakeGlueUp({ on: () => (revoked ? new Response("{}", { status: 401 }) : undefined) }) });
  const token = await app.connect();
  revoked = true;
  const r = await app.bizplug.call("GET", "/v1/events", { token });
  assert.equal(r.status, 401);
});
