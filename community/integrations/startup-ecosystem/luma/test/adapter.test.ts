/**
 * What the Luma adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts).
 * Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { KEY, ORG_KEY, fakeLuma, makeApp, request } from "./helpers.ts";

const lookup = (reference: string, email: string) => ({ body: { reference, verifier: { email } } });

test("connect: a calendar's key is checked with Luma, and the token never shows it", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Luma: Riverside Founders Hub");
  const token = r.json.connection_token as string;
  assert.match(token, /^lum_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  assert.equal(app.system.calls[0].key, KEY, "sent in x-luma-api-key");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.system.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Luma: Riverside Founders Hub", billing: { state: "free" } });
  assert.equal(app.system.calls.length, asked);

  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }, { api_key: ORG_KEY }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("BizPlug's signature is required on every call, reads included", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/events", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, signature: false, ...lookup("evt-pitch", "ada@startup.example") })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/organization")).status, 401, "no token");
});

test("organization: one calendar, no levels, one kind of request, events but no directory", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/organization", { token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.name, "Riverside Founders Hub");
  assert.deepEqual(r.json.levels, []);
  assert.deepEqual(r.json.request_kinds, [{ id: "event_seat", label: "Ask for a seat at an event", needs_level: false, needs_reference: true, reference_label: "Luma event link or ID", reference_from: "events" }]);
  assert.deepEqual(r.json.lookup.verifiers, ["email"]);
  assert.equal(r.json.directory, false);
  assert.equal(r.json.events, true);
  assert.equal((await app.bizplug.call("GET", "/v1/directory", { token })).status, 404);
});

test("events: upcoming public Luma events only, soonest first, with their place", async () => {
  const app = makeApp({ system: fakeLuma({ pageSize: 2 }) });
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/events", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.events, [
    { id: "evt-pitch", name: "Pitch night", start: "2027-03-10T22:00:00.000Z", end: "2027-03-11T00:30:00.000Z", location: "1 Hub Plaza, Charlotte, NC", registration_open: true },
    { id: "evt-full", name: "Office hours", start: "2027-03-15T15:00:00.000Z", end: "2027-03-15T17:00:00.000Z", location: "Online", registration_open: false },
  ]);
  assert.ok(!r.text.includes("Investor dinner"), "a private event is never listed");
  assert.ok(!r.text.includes("Founder breakfast"), "an event that ended is not listed");
  assert.ok(app.system.to("/calendars/events/list").length >= 2, "every page is read");
});

test("lookup: a registration's state by the event and the email; every miss is the same answer", async () => {
  const app = makeApp();
  const token = await app.connect();
  const found = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("evt-pitch", "ADA@startup.example") });
  assert.deepEqual(found.json, { found: true, kind: "registration", reference: "evt-pitch", state: "approved", due: "2027-03-10" });
  assert.ok(!found.text.includes("ada@") && !found.text.includes("gst-1"));

  const bySlug = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("luma.com/pitch-night", "ada@startup.example") });
  assert.equal(bySlug.json.found, true, "the event's link names it too");

  const misses = [
    lookup("evt-pitch", "someone@else.example"),
    lookup("evt-unknown", "ada@startup.example"),
    lookup("evt-private", "ada@startup.example"),
  ];
  for (const m of misses) {
    const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...m });
    assert.equal(r.text, JSON.stringify(NOT_FOUND), JSON.stringify(m));
  }
});

test("lookup: Luma answering 400 for a guest it does not have is a miss too", async () => {
  const app = makeApp({ system: fakeLuma({ guestNotFound: 400 }) });
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("evt-pitch", "nobody@here.example") });
  assert.equal(r.text, JSON.stringify(NOT_FOUND));
});

test("lookup: too many tries answer not found before Luma is asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (let i = 0; i < 5; i++) await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("evt-pitch", `guess${i}@x.example`) });
  const asked = app.system.to("/guests/get").length;
  const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("evt-pitch", "ada@startup.example") });
  assert.equal(r.text, JSON.stringify(NOT_FOUND));
  assert.equal(app.system.to("/guests/get").length, asked);
});

test("request: a seat is asked for as pending approval; one request id makes one; the host decides in Luma", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "received");
  assert.equal(r.json.kind, "event_seat");
  assert.ok(!r.json.id.includes("sara"), "the id holds no email");
  const added = app.system.to("/guests/add");
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].body, { event_id: "evt-pitch", guests: [{ email: "sara@newco.example", name: "Sara Khan" }], approval_status: "pending_approval" });

  const again = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(again.json.id, r.json.id);
  assert.equal(app.system.to("/guests/add").length, 1, "the same request id adds no second guest");

  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "received");
  app.system.decide("evt-pitch", "sara@newco.example", "approved");
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "approved");
  app.system.decide("evt-pitch", "sara@newco.example", "declined");
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "declined");

  const w = await app.bizplug.call("DELETE", `/v1/request/${r.json.id}`, { token });
  assert.equal(w.status, 409);
  assert.equal(w.json.error.code, "unavailable");
});

test("request: someone already on the guest list is not added again, and the answer says nothing about them", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_known0001", customer: { name: "Ada", email: "ada@startup.example" } }) });
  assert.equal(r.json.state, "received");
  assert.equal(app.system.to("/guests/add").length, 0);
  const st = await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token });
  assert.equal(st.json.state, "received", "never their earlier approval");
  assert.equal(app.system.guests.get("evt-pitch")![0].approval_status, "approved", "their registration is left as it was");
});

test("request: a person Luma skips gets the same answer", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_skip00001", customer: { name: "Gone", email: "gone@nowhere.example" } }) });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "received");
});

test("request: only an upcoming public event with registration open", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (const reference of [undefined, "evt-private", "evt-past", "evt-unknown"]) {
    const r = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: `bpreq_${reference ?? "none"}_x`.replace(/[^A-Za-z0-9_-]/g, "_"), reference }) });
    assert.equal(r.status, 400, String(reference));
  }
  const closed = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_closed001", reference: "evt-full" }) });
  assert.equal(closed.status, 409);
  assert.equal(closed.json.error.code, "unavailable");
  assert.equal(app.system.to("/guests/add").length, 0);
});

test("a request id from another connection opens nothing", async () => {
  const app = makeApp();
  const one = await app.connect();
  const two = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token: one, body: request() });
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token: two })).status, 404);
});

test("a key Luma stops accepting asks the organization to connect again", async () => {
  let revoked = false;
  const app = makeApp({ system: fakeLuma({ on: () => (revoked ? new Response("{}", { status: 401 }) : undefined) }) });
  const token = await app.connect();
  revoked = true;
  const r = await app.bizplug.call("GET", "/v1/events", { token });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "unauthorized");
});
