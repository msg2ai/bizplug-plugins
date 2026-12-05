/** Requests: one row in Requests per BizPlug request id, its state, withdrawing; the Members table never touched. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryKv } from "../../../kit/src/index.ts";
import { fakeAirtable, makeApp, request } from "./helpers.ts";

const rows = (app: ReturnType<typeof makeApp>) => app.airtable.data.tables[2].records;

test("request: an application becomes one Requests row, written as the convention says", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request({ reference: "UNIT-4B" }) });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "received");
  assert.equal(r.json.kind, "membership_application");
  assert.match(r.json.id, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(rows(app).length, 1);
  const f = rows(app)[0].fields;
  assert.deepEqual({ ...f, "Request ID": undefined }, { "Request ID": undefined, Kind: "Membership application", Status: "Received", Name: "Sara Khan", Email: "sara@newco.example", Message: "We are a 12-person software firm in Doha.", Topic: "Join as a small business", Phone: "+974 3300 4400", Level: "Small business", Reference: "UNIT-4B" });
  assert.match(String(f["Request ID"]), /^[A-Za-z0-9_-]{22}$/);
  assert.equal(app.airtable.calls.filter((c) => c.path.includes("tblMembers")).length, 0, "the Members table is never read for a request");
  const create = app.airtable.calls.find((c) => c.method === "POST" && c.path.endsWith("/tblRequests000001"))!;
  assert.equal(create.body.typecast, true);
});

test("request: one request id makes one row, also when the answer was lost or on another instance", async () => {
  const store = new MemoryKv();
  const airtable = fakeAirtable();
  const a = makeApp({ store, airtable });
  const token = await a.connect();
  const first = await a.bizplug.call("POST", "/v1/request", { token, body: request() });
  const again = await a.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(again.json.id, first.json.id);
  assert.equal(rows(a).length, 1);
  // Another instance that does not share the store finds the row by its Request ID instead of making another.
  const b = makeApp({ store: new MemoryKv(), airtable, env: { ...a.env } });
  const lost = await b.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(lost.status, 200, lost.text);
  assert.equal(rows(a).length, 1);
  assert.equal(lost.json.state, "received");
  const other = await a.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0002abcd", kind: "enquiry", level: undefined }) });
  assert.equal(other.json.kind, "enquiry");
  assert.equal(rows(a).length, 2);
  assert.equal(rows(a)[1].fields.Kind, "Enquiry");
  assert.equal(rows(a)[1].fields.Level, undefined);
});

test("request: a closed level, a kind not offered, and no Requests table are refused", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request({ level: "rec00000000000101" }) })).status, 400, "Corporate takes no applications");
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request({ kind: "volunteer_signup" }) })).status, 400);
  const none = makeApp();
  none.airtable.data.tables.splice(2, 1);
  const t = await none.connect();
  const r = await none.bizplug.call("POST", "/v1/request", { token: t, body: request() });
  assert.equal(r.status, 409);
  assert.deepEqual((await none.bizplug.call("GET", "/v1/organization", { token: t })).json.request_kinds, []);
});

test("request state: the row's Status in track/1's words; withdrawing while open; decided ones are 409", async () => {
  const app = makeApp();
  const token = await app.connect();
  const id = (await app.bizplug.call("POST", "/v1/request", { token, body: request() })).json.id;
  const state = async () => (await app.bizplug.call("GET", `/v1/request/${id}`, { token })).json;
  assert.deepEqual(await state(), { id, state: "received" });
  rows(app)[0].fields.Status = "In review";
  assert.equal((await state()).state, "under_review");
  const w = await app.bizplug.call("DELETE", `/v1/request/${id}`, { token });
  assert.deepEqual(w.json, { state: "withdrawn" });
  assert.equal(rows(app)[0].fields.Status, "Withdrawn");
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token })).json, { state: "withdrawn" }, "idempotent");
  assert.equal((await state()).state, "withdrawn");

  const id2 = (await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0003abcd" }) })).json.id;
  rows(app)[1].fields.Status = "Approved";
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id2}`, { token })).json.state, "approved");
  assert.equal((await app.bizplug.call("DELETE", `/v1/request/${id2}`, { token })).status, 409);
  rows(app)[1].fields.Status = "Declined";
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id2}`, { token })).json.state, "declined");
  // The organization deleted the row: closed.
  rows(app).splice(1, 1);
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id2}`, { token })).json.state, "closed");
  // A status never shows the email or the phone.
  assert.ok(!JSON.stringify(await state()).includes("newco"));
});

test("request ids open only on their own connection; a made-up id is 404", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const id = (await app.bizplug.call("POST", "/v1/request", { token, body: request() })).json.id;
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/request/rec00000000000001", { token })).status, 404);
});
