/** Sending a job to Jobber from a signed estimate: once, whatever is repeated; its state; withdrawing it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { localDateTime, stateOf } from "../src/app.ts";
import { ADDRESS, CUSTOMER, instance, JOB } from "./helpers.ts";

async function estimated(a: ReturnType<typeof instance>, job: Record<string, unknown> = JOB) {
  const token = await a.connect();
  const e = await a.bizplug.call("POST", "/v1/estimate", { token, body: job });
  assert.ok(e.json.offer, e.text);
  const body = (over: Record<string, unknown> = {}) => ({ method: "host_confirms", offer: e.json.offer.signature.jws, ...job, customer: CUSTOMER, address: ADDRESS, description: "Two storeys; the back windows are hard to reach.", ...over });
  const send = (over: Record<string, unknown> = {}) => a.bizplug.call("POST", "/v1/request", { token, body: body(over) });
  return { token, e, send, body };
}

test("a request: a new Jobber client with the job's address, then a Request with the job, the estimate and the customer's words", async () => {
  const a = instance();
  const { send } = await estimated(a);
  const r = await send();
  assert.deepEqual([r.status, r.json.state], [200, "requested"], r.text);
  assert.deepEqual(a.jobber.ops().filter((o) => o.startsWith("BizPlugClient") || o === "BizPlugRequestCreate"), ["BizPlugClientByEmail", "BizPlugClientCreate", "BizPlugRequestCreate"]);
  const [client] = [...a.jobber.state.clients.values()];
  assert.deepEqual([client.firstName, client.lastName, client.emails, client.properties], ["Ana", "Silva", [{ description: "MAIN", primary: true, address: "ana@example.com" }], [{ address: { street1: "4 Elm St", city: "Austin", province: "TX", postalCode: "78704", country: "US" } }]]);
  const [req] = [...a.jobber.state.requests.values()];
  assert.equal(req.clientId, client.id);
  assert.match(req.title, /^Window cleaning per window, Gutter cleaning \(BizPlug [A-Za-z0-9_-]{12}\)$/);
  const sections = Object.fromEntries(req.requestDetails.form.sections.map((s: { label: string; items: { label: string; answerText: string }[] }) => [s.label, s.items]));
  assert.deepEqual(sections.Job, [
    { label: "Window cleaning per window x 18 window", answerText: "$133.00; add-ons: Screen washing" },
    { label: "Gutter cleaning x 1", answerText: "from $129.00" },
  ]);
  assert.match(sections.Estimate[0].answerText, /^From \$262\.00 plus tax, worked out from your Jobber prices\. An estimate shown to the customer, not a final price\.$/);
  assert.equal(sections["In the customer's words"][0].answerText, "Two storeys; the back windows are hard to reach.");
  assert.equal(sections["Preferred dates"][0].answerText, "2027-03-04");
  assert.match(sections["Contact and address"][0].answerText, /Ana Silva, ana@example.com, \+1 512 555 0199/);
  assert.equal(req.assessment, undefined);
});

test("idempotency: one estimate makes one request, repeated, or on another instance of the same deployment", async () => {
  const a = instance();
  const { send, body, token } = await estimated(a);
  const first = await send();
  const again = await send();
  assert.equal(again.json.id, first.json.id);
  // Another instance sharing the deployment's secrets and store answers the same, and makes nothing.
  const b = instance({ env: a.env, store: a.store, time: a.time, jobber: a.jobber });
  const there = await b.bizplug.call("POST", "/v1/request", { token, body: body() });
  assert.equal(there.json.id, first.json.id, there.text);
  assert.equal(a.jobber.state.requests.size, 1);
  assert.equal(a.jobber.ops().filter((o) => o === "BizPlugRequestCreate").length, 1);
});

test("a lost answer: Jobber made the request, the adapter never heard; the retry finds it by the reference in its title", async () => {
  const a = instance();
  const { send } = await estimated(a);
  // Jobber makes the request, then the connection drops before the answer reaches the adapter.
  let dropped = false;
  const origSet = a.jobber.state.requests.set.bind(a.jobber.state.requests);
  a.jobber.state.requests.set = (k, v) => {
    const out = origSet(k, v);
    if (!dropped) {
      dropped = true;
      throw new TypeError("network down after the write");
    }
    return out;
  };
  const lost = await send();
  assert.equal(lost.status, 503, lost.text);
  assert.equal(a.jobber.state.requests.size, 1, "Jobber has it");
  // The claim is kept for a short while (the kit's placeOnce), then the retry looks before it makes anything.
  a.time.advance(2 * 60_000 + 1000);
  const retry = await send();
  assert.equal(retry.json.state, "requested", retry.text);
  assert.equal(a.jobber.state.requests.size, 1, "still one request");
  assert.ok(a.jobber.ops().includes("BizPlugClientRequests"));
});

test("a request is refused: a job that is not the one estimated, a stranger's offer, an expired one, no address, changed prices", async () => {
  const a = instance();
  const { send, token } = await estimated(a);
  assert.match((await send({ items: [{ service: "svc-11", quantity: 19, add_ons: ["svc-15"] }, { service: "svc-12" }] })).json.error.message, /not the one estimated/);
  assert.match((await send({ address: undefined })).json.error.message, /address is required/);
  assert.match((await send({ address: { ...ADDRESS, postal_code: "78701" } })).json.error.message, /not the one estimated/);
  assert.match((await send({ method: "bizplug_checkout" })).json.error.message, /host_confirms/);
  assert.equal((await a.bizplug.call("POST", "/v1/request", { token, body: { method: "host_confirms" }, signature: false })).status, 401);
  // The business changed a price since the estimate: nothing is sent, and the customer is asked to estimate again.
  a.jobber.state.products[0].defaultUnitCost = 7;
  const changed = await send();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices changed/);
  assert.equal(a.jobber.state.requests.size, 0);
  a.jobber.state.products[0].defaultUnitCost = 6;
  // Another connection's estimate does not open this one.
  const other = await a.connect();
  const theirs = await a.bizplug.call("POST", "/v1/estimate", { token: other, body: JOB });
  assert.match((await send({ offer: theirs.json.offer.signature.jws })).json.error.message, /not an estimate for this connection/);
  // An estimate's time is up after 10 minutes.
  a.time.advance(11 * 60_000);
  assert.match((await send()).json.error.message, /expired/);
});

test("an existing client is found by email; a needs-visit estimate asks for an assessment at the wished time, in the business's time zone", async () => {
  const a = instance();
  const { send } = await estimated(a, { items: [{ service: "svc-14" }], postal_code: "78704" });
  const first = await send({ book_visit: { start: "2027-03-03T15:30:00Z" } });
  assert.deepEqual(first.json.visit, { state: "requested", start: "2027-03-03T15:30:00Z" });
  const [req] = [...a.jobber.state.requests.values()];
  assert.deepEqual(req.assessment.schedule.startAt, { date: "2027-03-03", time: "09:30:00", timezone: "America/Chicago" });
  assert.match(req.assessment.instructions, /Needs a visit or a call: Roof moss removal is priced on request\./);
  // The same customer, a second job: no second client.
  const { send: send2 } = await estimated(a);
  assert.equal((await send2({ customer: { ...CUSTOMER, email: "ANA@example.com" } })).json.state, "requested");
  assert.equal(a.jobber.state.clients.size, 1);
  assert.equal(a.jobber.state.requests.size, 2);
  assert.equal(localDateTime("2027-07-01T23:30:00Z", "Europe/London").date, "2027-07-02");
});

test("state: Jobber's request, quotes and jobs in quote/1's words; withdrawing while it is new", async () => {
  const a = instance();
  const { send, token } = await estimated(a);
  const { id } = (await send()).json;
  const state = async () => (await a.bizplug.call("GET", `/v1/request/${id}`, { token })).json.state;
  const [req] = [...a.jobber.state.requests.values()];
  assert.equal(await state(), "requested");
  const r = await a.bizplug.call("GET", `/v1/request/${id}`, { token });
  assert.equal(r.json.updated_at, "2027-03-01T15:00:00Z");
  req.requestStatus = "assessment_completed";
  assert.equal(await state(), "reviewing");
  req.quotes = [{ id: "q1", quoteStatus: "awaiting_response" }];
  assert.equal(await state(), "quoted");
  // Taken on: it can no longer be withdrawn here.
  const late = await a.bizplug.call("DELETE", `/v1/request/${id}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  req.quotes = [{ id: "q1", quoteStatus: "approved" }];
  assert.equal(await state(), "accepted");
  req.quotes = [];
  req.requestStatus = "archived";
  assert.equal(await state(), "declined", "archived by the business");
  // A new request, withdrawn by the customer, reads cancelled.
  const fresh = await estimated(a);
  const second = (await fresh.send()).json.id;
  const w = await a.bizplug.call("DELETE", `/v1/request/${second}`, { token: fresh.token });
  assert.deepEqual(w.json, { state: "cancelled" });
  assert.equal((await a.bizplug.call("GET", `/v1/request/${second}`, { token: fresh.token })).json.state, "cancelled");
  assert.deepEqual((await a.bizplug.call("DELETE", `/v1/request/${second}`, { token: fresh.token })).json, { state: "cancelled" });
  // Ids are tagged for their connection.
  assert.equal((await a.bizplug.call("GET", `/v1/request/${second}`, { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", "/v1/request/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  // The mapping itself.
  assert.equal(stateOf({ requestStatus: "upcoming" }, false), "scheduled");
  assert.equal(stateOf({ requestStatus: "converted", jobs: { nodes: [{ id: "j" }] } }, false), "accepted");
  assert.equal(stateOf({ requestStatus: "completed" }, false), "completed");
});
