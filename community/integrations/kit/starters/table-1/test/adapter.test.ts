/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every
 * call here is signed the way BizPlug signs it. Keep these when you change the adapter for your reservation system:
 * most of them are about table/1, not about Starter Tables.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../src/index.ts";
import { CUSTOMER, KEY, fakeSystem, makeApp } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
type Slot = { slot: string; local_time: string; available: boolean; reason?: string; shift?: { id: string } };

/** A signed offer for a time and party, and the body /v1/reservation takes for it. */
async function offerFor(app: App, token: string, slot: string, party: number) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: { slot, party } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "available", r.text);
  const jws = r.json.offer.signature.jws as string;
  return { answer: r.json, offer: r.json.offer.offer, jws, body: (over: Record<string, unknown> = {}) => ({ method: "host_confirms", offer: jws, slot, party, customer: CUSTOMER, ...over }) };
}

test("connect: the key is checked with Starter Tables, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter Tables: Trattoria Sole");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
  }
});

test("BizPlug's signature is required on every call; a disconnected token opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status")).status, 401, "no token");
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
});

test("status and location: the restaurant as Starter Tables knows it", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual((await app.bizplug.call("GET", "/v1/status", { token })).json, { ok: true, label: "Starter Tables: Trattoria Sole", billing: { state: "free" } });
  assert.deepEqual((await app.bizplug.call("GET", "/v1/location", { token })).json, { id: "R7", name: "Trattoria Sole", currency: "EUR", timezone: "Europe/Rome", fulfilment: [], methods: ["host_confirms"], lead_minutes: 60 });
});

test("availability: every time of the day in UTC and local time, with why one is closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const ask = async (q: string) => (await app.bizplug.call("GET", `/v1/availability?${q}`, { token })).json;
  const tue = await ask("date=2027-03-02&party=4");
  assert.deepEqual([tue.date, tue.party, tue.timezone, tue.slots.length], ["2027-03-02", 4, "Europe/Rome", 10]);
  assert.deepEqual(tue.slots[0], { slot: "2027-03-02T11:00:00Z", local_time: "12:00", shift: { id: "lunch", name: "Lunch" }, available: true, methods: ["host_confirms"] });
  assert.deepEqual(tue.slots[1], { slot: "2027-03-02T11:30:00Z", local_time: "12:30", shift: { id: "lunch", name: "Lunch" }, available: false, reason: "full" });
  assert.equal((await ask("date=2027-03-02&party=2")).slots[1].available, true, "10 of 12 covers taken: two more fit");
  assert.ok((await ask("date=2027-03-02&party=9")).slots.every((s: Slot) => s.reason === "party_too_large"));
  // Today, 13:00 in Rome, with an hour's notice: lunch is too soon, dinner is open.
  const today = await ask("date=2027-03-01&party=2");
  assert.deepEqual(today.slots.map((s: Slot) => s.reason ?? "open"), ["too_soon", "too_soon", "too_soon", "too_soon", "open", "open", "open", "open", "open", "open"]);
  assert.deepEqual((await ask("date=2027-03-07&party=2")).slots, [], "closed on Sundays");
  for (const q of ["date=2027-03-02&party=0", "date=2027-02-30&party=2", "date=2028-03-02&party=2"]) assert.equal((await app.bizplug.call("GET", `/v1/availability?${q}`, { token })).status, 400, q);
});

test("quote: a signed offer for one time, or why not and the nearest open times", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await offerFor(app, token, "2027-03-02T18:30:00Z", 4);
  assert.equal(q.answer.offer.kind, "signed_table_offer");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  assert.deepEqual([q.offer.contract, q.offer.node_id, q.offer.request], ["table/1", "starter", { slot: "2027-03-02T18:30:00Z", party: 4 }]);
  assert.deepEqual(q.offer.reservation, { local_time: "19:30", timezone: "Europe/Rome", duration_minutes: 90, shift: { id: "dinner", name: "Dinner" }, methods: ["host_confirms"] });
  assert.ok(Date.parse(q.offer.valid_until) - Date.parse(q.offer.generated_at) <= 15 * 60_000);

  const full = (await app.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T11:30:00Z", party: 4 } })).json;
  assert.deepEqual(full, { state: "unavailable", reason: "full", alternatives: [{ slot: "2027-03-02T11:00:00Z" }, { slot: "2027-03-02T12:00:00Z" }, { slot: "2027-03-02T12:30:00Z" }] });
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T11:45:00Z", party: 2 } })).json.reason, "closed", "not a time the restaurant offers");
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T18:30:00Z", party: 2, area: "terrace" } })).status, 400);
});

test("reservation host_confirms: requested from a signed offer, made once; its state and cancelling", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await offerFor(app, token, "2027-03-02T18:30:00Z", 4);
  const r = await app.bizplug.call("POST", "/v1/reservation", { token, body: q.body({ note: "A high chair, please." }) });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  const made = [...app.system.bookings.values()].filter((b) => b.id !== "B100");
  assert.equal(made.length, 1);
  assert.deepEqual({ date: made[0].date, time: made[0].time, party: made[0].party, status: made[0].status, note: made[0].note }, { date: "2027-03-02", time: "19:30", party: 4, status: "pending", note: "A high chair, please." });
  assert.match(made[0].reference, /^bizplug-/);
  assert.deepEqual((await app.bizplug.call("POST", "/v1/reservation", { token, body: q.body({ note: "A high chair, please." }) })).json, r.json, "the same offer twice is one booking");
  assert.equal(app.system.to("/v1/bookings").filter((c) => c.method === "POST").length, 1);

  const state = async () => (await app.bizplug.call("GET", `/v1/reservation/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", slot: "2027-03-02T18:30:00Z", party: 4 });
  made[0].status = "confirmed";
  assert.equal((await state()).state, "confirmed", "the restaurant confirmed it in Starter Tables");

  const del = () => app.bizplug.call("DELETE", `/v1/reservation/${r.json.id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.deepEqual((await del()).json, { state: "cancelled" }, "again: the same answer");
  made[0].status = "seated";
  assert.deepEqual([(await del()).status, (await state()).state], [409, "seated"]);

  // Another connection's token does not open this reservation; an id that was never made opens nothing.
  const other = await app.connect();
  assert.equal((await app.bizplug.call("GET", `/v1/reservation/${r.json.id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/reservation/nothing-like-an-id-here-at-all", { token })).status, 404);
});

test("reservation: a changed party, another method, a time that filled, an expired offer: nothing is booked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await offerFor(app, token, "2027-03-02T11:00:00Z", 3);
  const reserve = (over: Record<string, unknown> = {}) => app.bizplug.call("POST", "/v1/reservation", { token, body: q.body(over) });
  assert.equal((await reserve({ party: 4 })).status, 400);
  assert.equal((await reserve({ method: "instant" })).status, 400);
  assert.equal((await reserve({ customer: { name: "Ana" } })).status, 400, "an email is required");
  app.system.bookings.set("B900", { id: "B900", date: "2027-03-02", time: "12:00", party: 10, status: "confirmed", name: "Bianchi", email: "b@example.com", reference: "walk-in" });
  const full = await reserve();
  assert.deepEqual([full.status, full.json.error.code], [409, "unavailable"]);
  assert.equal(app.system.bookings.size, 2, "nothing made");
  app.system.bookings.delete("B900");
  assert.equal((await reserve()).json.state, "requested", "the offer may be tried again once nothing was made");

  const late = await offerFor(app, token, "2027-03-02T18:00:00Z", 2);
  app.time.advance(10 * 60_000 + 1);
  assert.match((await app.bizplug.call("POST", "/v1/reservation", { token, body: late.body() })).json.error.message, /expired/);
});

test("instant: a restaurant whose system confirms at once is offered and answers `confirmed`", async () => {
  const app = makeApp({ system: fakeSystem({ confirms: "instantly" }) });
  const token = await app.connect();
  const q = await offerFor(app, token, "2027-03-02T18:30:00Z", 2);
  assert.deepEqual(q.offer.reservation.methods, ["instant"]);
  const r = await app.bizplug.call("POST", "/v1/reservation", { token, body: q.body({ method: "instant" }) });
  assert.equal(r.json.state, "confirmed", r.text);
  assert.equal((await app.bizplug.call("GET", `/v1/reservation/${r.json.id}`, { token })).json.state, "confirmed");
});
