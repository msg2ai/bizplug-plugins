/** Calendly event types as appt/1 services, and the user as a location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("services: length, never a price, and how each is booked; paid, secret, poll and one-off event types left out", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.services.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(Object.keys(by).sort(), ["CALLBACK00000001", "CHECKUP000000001", "CLASS00000000001", "CONSULT000000001", "INTAKE0000000001"]);
  assert.deepEqual(by.CHECKUP000000001, { id: "CHECKUP000000001", name: "Check-up and cleaning", description: "Exam, scale and polish.", duration_minutes: 45, price: null, bookable_online: true, methods: ["instant"] });
  assert.deepEqual(by.CONSULT000000001.methods, ["instant"], "a required phone question is answered with the customer's phone");
  assert.deepEqual(by.INTAKE0000000001.methods, ["partner_link"], "a required question of the business's own: its page asks it");
  assert.deepEqual([by.CLASS00000000001.bookable_online, by.CLASS00000000001.methods], [false, undefined], "a group event: described, not booked here");
  assert.deepEqual(by.CALLBACK00000001.methods, ["instant"]);
  assert.ok(r.json.services.every((s: { price: unknown; currency?: string }) => s.price === null && s.currency === undefined));
});

test("an event type that turns paid, inactive or deleted is no longer offered after the next read", async () => {
  const t = instance();
  const token = await t.connect();
  t.cal.state.eventTypes[0].is_paid = true;
  t.cal.state.eventTypes[1].active = false;
  t.cal.state.eventTypes[3].deleted_at = "2027-03-25T09:00:00.000000Z";
  t.time.advance(61_000);
  const ids = (await t.bizplug.call("GET", "/v1/services", { token })).json.services.map((s: { id: string }) => s.id);
  assert.deepEqual(ids.sort(), ["CALLBACK00000001", "CLASS00000000001"]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "CHECKUP000000001", start: "2027-03-29T07:00:00Z" } })).status, 404);
});

test("location: the user's name, time zone and scheduling page; Calendly gives no hours, address or currency", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, { id: "USERSTUDIO000001", name: "Studio Dental Gent", timezone: "Europe/Brussels", booking_url: "https://calendly.com/studio-dental", methods: ["instant", "partner_link"] });
});
