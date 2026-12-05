/** The offer and the hand-off: a signed offer for an open time, then the business's own Vagaro page. Nothing is ever made. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { GABRIELLE, LISTING, MENS, makeApp } from "./helpers.ts";
import { idOf } from "../src/app.ts";

const FRIDAY_10 = "2027-03-12T15:00:00Z";

test("quote: a signed offer for exactly the time asked, with Vagaro's price and partner_link only", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: { service: idOf(MENS), start: FRIDAY_10 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "available");
  const { offer, signature } = r.json.offer;
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(signature.jws, { keys: jwks.keys }).ok);
  assert.deepEqual(payloadOf(signature.jws), offer);
  assert.deepEqual(offer.appointment, { service: { id: idOf(MENS), name: "Mens Haircut" }, start: FRIDAY_10, end: "2027-03-12T15:30:00Z", date: "2027-03-12", local_time: "10:00", timezone: "America/New_York", duration_minutes: 30 });
  assert.deepEqual(offer.price, { currency: "USD", minor_unit: true, exact: true, total: 2199 });
  assert.deepEqual(offer.booking, { methods: ["partner_link"] });
  assert.equal(offer.node_id, "vagaro");
});

test("quote: one person, their name and their own price; a service without one exact price has none", async () => {
  const app = makeApp();
  const token = await app.connect();
  const staff = idOf(GABRIELLE);
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: { service: "womens-cut", start: FRIDAY_10, staff } });
  assert.equal(r.json.state, "available", r.text);
  assert.deepEqual(r.json.offer.offer.appointment.staff, { id: staff, name: "Gabrielle Smith" });
  assert.equal(r.json.offer.offer.appointment.duration_minutes, 60);
  assert.equal(r.json.offer.offer.price, null, "prices are not shown online for this service");
  const any = await app.bizplug.call("POST", "/v1/quote", { token, body: { service: "color", start: "2027-03-12T16:00:00Z" } });
  assert.equal(any.json.offer.offer.price, null, "a 'from' price is never named");
});

test("quote: a time taken since, or never open, answers not_open with the nearest open times", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.system.take("2027-03-12", "10:00");
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: { service: idOf(MENS), start: FRIDAY_10 } });
  assert.equal(r.json.state, "unavailable");
  assert.equal(r.json.reason, "not_open");
  assert.deepEqual(r.json.alternatives.map((a: { local_time: string }) => a.local_time).sort(), ["09:00", "09:30", "10:30"], "the nearest first; of equals, the earlier");
  assert.equal(r.json.alternatives.length, 3);
  const q = (body: Record<string, unknown>) => app.bizplug.call("POST", "/v1/quote", { token, body: { service: idOf(MENS), start: "2027-03-12T15:30:00Z", ...body } });
  assert.deepEqual((await q({ staff: "someone" })).json, { state: "unavailable", reason: "unknown_staff" });
  assert.deepEqual((await q({ duration: 60 })).json, { state: "unavailable", reason: "duration_not_offered" });
  assert.equal((await q({ service: "nope" })).status, 404);
});

test("appointment: partner_link opens the business's Vagaro page, once per offer; no other method, no customer sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await app.bizplug.call("POST", "/v1/quote", { token, body: { service: idOf(MENS), start: FRIDAY_10 } });
  const body = { method: "partner_link", offer: q.json.offer.signature.jws, service: idOf(MENS), start: FRIDAY_10 };
  const before = app.system.calls.length;
  const r = await app.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "redirect");
  const link = new URL(r.json.url);
  assert.equal(link.origin, "https://adapters.example");
  const go = await app.bizplug.browse(link.pathname.replace(/^\/vagaro/, ""));
  assert.deepEqual([go.status, go.headers.get("location")], [302, LISTING]);
  const again = await app.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual(again.json, r.json, "the same answer again");
  assert.equal(app.system.calls.length, before, "nothing is sent to Vagaro: its API cannot book");

  assert.equal((await app.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "instant", customer: { name: "Ana", email: "ana@example.com" } } })).status, 400, "only partner_link");
  assert.equal((await app.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-12T15:30:00Z" } })).status, 400, "not the time offered");
});

test("appointment state and cancel: nothing was made here, so no id opens (404)", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (const [m, path] of [["GET", "/v1/appointment/abc123"], ["DELETE", "/v1/appointment/abc123"]] as const) {
    const r = await app.bizplug.call(m, path, { token });
    assert.deepEqual([r.status, r.json.error.code], [404, "not_found"], `${m} ${path}`);
  }
  assert.equal((await app.bizplug.call("POST", "/v1/appointment/abc123/reschedule", { token, body: {} })).status, 404, "no reschedule capability");
});
