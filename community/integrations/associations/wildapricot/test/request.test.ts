/** Requests: one BizPlug request id makes one application or enquiry in Wild Apricot; its status; withdrawing it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CUSTOMER, instance, request } from "./helpers.ts";

const contactsOf = (a: ReturnType<typeof instance>, email: string) => [...a.wa.state.contacts.values()].filter((c) => c.Email === email);
const notes = (c: { FieldValues: { SystemCode: string; Value: unknown }[] }) => String(c.FieldValues.find((v) => v.SystemCode === "Notes")?.Value ?? "");

test("membership application: a new contact with the level, PendingNew, no invoice, and a dated note; the organization reviews it", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "received");
  assert.equal(r.json.kind, "membership_application");
  const [c] = contactsOf(a, CUSTOMER.email);
  assert.equal(c.FirstName, "Sara");
  assert.equal(c.LastName, "Khan");
  assert.equal(c.Status, "PendingNew");
  assert.equal(c.MembershipEnabled, true);
  assert.equal(c.MembershipLevel.Id, 8);
  assert.equal(c.lastRecreateInvoice, false, "no invoice: dues are never taken through BizPlug");
  assert.match(notes(c), /^2027-03-01 BizPlug \[bizplug:[A-Za-z0-9_-]{22}\] Membership application \(Small business\): Join as a small business - We are a 12-person software firm in Doha\. \(tel\. \+974 3300 4400\)$/);
  assert.equal((await a.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "under_review");
  // The organization approves it in Wild Apricot.
  c.Status = "Active";
  assert.deepEqual((await a.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json, { id: r.json.id, state: "approved" });
});

test("one request id, one request: a repeat, a retry after a lost answer and two at once all make one contact", async () => {
  const a = instance();
  const token = await a.connect();
  const [x, y] = await Promise.all([a.bizplug.call("POST", "/v1/request", { token, body: request() }), a.bizplug.call("POST", "/v1/request", { token, body: request() })]);
  const ok = [x, y].filter((r) => r.status === 200);
  assert.ok(ok.length >= 1);
  for (const r of [x, y]) if (r.status !== 200) assert.equal(r.status, 503, "the second waits for the first");
  const again = await a.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(again.json.id, ok[0].json.id);
  assert.equal(contactsOf(a, CUSTOMER.email).length, 1);
  assert.equal(notes(contactsOf(a, CUSTOMER.email)[0]).split("\n").length, 1, "one note");

  // Wild Apricot made the contact but the answer was lost: the claim holds two minutes, then the mark finds it.
  const b = instance();
  const t2 = await b.connect();
  b.wa.fail(-1, (c) => c.method === "POST" && c.path === "/accounts/42/contacts");
  const lost = await b.bizplug.call("POST", "/v1/request", { token: t2, body: request() });
  assert.equal(lost.status, 503);
  assert.equal(contactsOf(b, CUSTOMER.email).length, 1, "made, though nobody heard");
  assert.equal((await b.bizplug.call("POST", "/v1/request", { token: t2, body: request() })).status, 503, "within two minutes the claim holds");
  b.time.advance(2 * 60_000 + 1);
  const d = await b.bizplug.call("POST", "/v1/request", { token: t2, body: request() });
  assert.equal(d.status, 200, d.text);
  assert.equal((await b.bizplug.call("GET", `/v1/request/${d.json.id}`, { token: t2 })).json.state, "under_review", "found by its mark, as the application it is");
  assert.equal(notes(contactsOf(b, CUSTOMER.email)[0]).split("\n").length, 1, "and not noted twice");
  const e = await b.bizplug.call("POST", "/v1/request", { token: t2, body: request({ request_id: "bpreq_0002abcd", kind: "enquiry", level: undefined, topic: "Sponsorship", message: "Do you take event sponsors?" }) });
  assert.equal(e.status, 200);
  assert.notEqual(e.json.id, d.json.id, "another request id is another request");
  assert.equal(contactsOf(b, CUSTOMER.email).length, 1, "the same person is one contact");
  assert.equal(notes(contactsOf(b, CUSTOMER.email)[0]).split("\n").length, 2);
});

test("a request never says whether the email was known: a member applying is passed on as a note, and answers alike", async () => {
  const a = instance();
  const token = await a.connect();
  const known = await a.bizplug.call("POST", "/v1/request", { token, body: request({ customer: { name: "Someone", email: "ops@acme.example" } }) });
  const fresh = await a.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0003abcd" }) });
  assert.deepEqual(Object.keys(known.json).sort(), Object.keys(fresh.json).sort());
  assert.equal(known.json.state, fresh.json.state);
  assert.equal(known.json.id.length, fresh.json.id.length);
  const acme = a.wa.state.contacts.get(1001);
  assert.equal(acme.Status, "Active", "the membership is untouched");
  assert.equal(acme.MembershipLevel.Id, 7);
  assert.equal(acme.FirstName, "Omar", "nothing the requester typed overwrites the record");
  assert.match(notes(acme), /^Paid by bank transfer\n2027-03-01 BizPlug \[bizplug:.*\] Membership application/);
  // Its status says nothing of the existing membership either.
  assert.deepEqual((await a.bizplug.call("GET", `/v1/request/${known.json.id}`, { token })).json.state, "received");
  // A known contact that is not a member may apply.
  const pat = await a.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0004abcd", customer: { name: "Pat Prospect", email: "pat@prospect.example" } }) });
  assert.equal(a.wa.state.contacts.get(1007).Status, "PendingNew");
  assert.equal((await a.bizplug.call("GET", `/v1/request/${pat.json.id}`, { token })).json.state, "under_review");
});

test("withdrawing: an application still pending is rejected in Wild Apricot; an enquiry is noted; both answer withdrawn, again and again", async () => {
  const a = instance();
  const token = await a.connect();
  const app = (await a.bizplug.call("POST", "/v1/request", { token, body: request() })).json;
  const w = await a.bizplug.call("DELETE", `/v1/request/${app.id}`, { token });
  assert.deepEqual(w.json, { state: "withdrawn" });
  const c = contactsOf(a, CUSTOMER.email)[0];
  assert.deepEqual(a.wa.state.rejected, [c.Id]);
  assert.match(notes(c), /withdrawn by the person\.$/);
  assert.deepEqual((await a.bizplug.call("DELETE", `/v1/request/${app.id}`, { token })).json, { state: "withdrawn" });
  assert.equal((await a.bizplug.call("GET", `/v1/request/${app.id}`, { token })).json.state, "withdrawn");
  assert.equal(a.wa.state.rejected.length, 1);

  const enq = (await a.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0005abcd", kind: "enquiry", level: undefined }) })).json;
  assert.equal((await a.bizplug.call("GET", `/v1/request/${enq.id}`, { token })).json.state, "received");
  assert.equal((await a.bizplug.call("DELETE", `/v1/request/${enq.id}`, { token })).json.state, "withdrawn");

  // An application already approved cannot be withdrawn here.
  const ok = (await a.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0006abcd", customer: { name: "Ali Nasser", email: "ali@nasser.example" } }) })).json;
  contactsOf(a, "ali@nasser.example")[0].Status = "Active";
  assert.equal((await a.bizplug.call("DELETE", `/v1/request/${ok.id}`, { token })).status, 409);
});

test("a request is read as track/1 defines it, and its id opens only on its own connection", async () => {
  const a = instance();
  const token = await a.connect();
  const bad = async (over: Record<string, unknown>, why: RegExp) => {
    const r = await a.bizplug.call("POST", "/v1/request", { token, body: request(over) });
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.match(r.json.error.message, why);
  };
  await bad({ request_id: "short" }, /request_id/);
  await bad({ method: "instant" }, /host_confirms/);
  await bad({ kind: "maintenance" }, /kind must be one of/);
  await bad({ level: "9" }, /open to applications/);
  await bad({ level: undefined }, /open to applications/);
  await bad({ topic: "" }, /topic/);
  await bad({ message: "<b></b>" }, /message/);
  await bad({ customer: { name: "X", email: "nope" } }, /customer.email/);
  assert.equal(a.wa.apiCalls().filter((c) => c.method !== "GET").length, 0, "nothing written");

  const id = (await a.bizplug.call("POST", "/v1/request", { token, body: request() })).json.id;
  const other = await a.connect();
  assert.equal((await a.bizplug.call("GET", `/v1/request/${id}`, { token: other })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/request/${id.slice(0, -2)}AA`, { token })).status, 404);
});
