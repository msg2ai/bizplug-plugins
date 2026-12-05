/** Cal.com event types as appt/1 services, and the account as a location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("services: length, lengths to choose, a price only where Cal.com states one, and how each is booked", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.services.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(by["1201"], { id: "1201", name: "Check-up and cleaning", description: "Exam, scale and polish.", duration_minutes: 45, price: null, bookable_online: true, methods: ["instant"] }, "no payment app: Cal.com says nothing about the price");
  assert.deepEqual(by["1202"], { id: "1202", name: "Implant consultation", duration_minutes: 30, durations: [30, 60], price: null, bookable_online: true, methods: ["host_confirms"] }, "requires confirmation");
  assert.deepEqual(by["1203"], { id: "1203", name: "Whitening", duration_minutes: 60, price: 25000, currency: "EUR", bookable_online: true, methods: ["partner_link"], payment: "on_booking_page" }, "paid: in minor units, booked and paid on Cal.com's page");
  assert.deepEqual(by["1204"].methods, ["instant", "host_confirms"], "confirmation only at short notice");
  assert.equal(by["1205"], undefined, "hidden: not offered");
  assert.deepEqual([by["1206"].bookable_online, by["1206"].methods], [false, undefined], "seats: described, not booked here");
  assert.deepEqual(by["1207"].methods, ["partner_link"], "a required question of the business's own: its page asks it");
  assert.ok(t.cal.calls.filter((c) => c.path === "/event-types").every((c) => c.version === "2026-06-12"));
});

test("a price Cal.com gives in a currency that cannot be passed on exactly is no price", async () => {
  const t = instance();
  const token = await t.connect();
  Object.assign(t.cal.state.eventTypes[2], { currency: "huf", price: 990000 });
  t.time.advance(61_000);
  const whitening = (await t.bizplug.call("GET", "/v1/services", { token })).json.services.find((s: { id: string }) => s.id === "1203");
  assert.deepEqual([whitening.price, whitening.currency, whitening.methods], [null, undefined, ["partner_link"]]);
});

test("location: the profile's name and time zone, the default schedule's weekly hours, the account's page", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: "41",
    name: "Studio Dental Gent",
    timezone: "Europe/Brussels",
    currency: "EUR",
    booking_url: "https://cal.com/studio-dental",
    hours: [
      ...["mon", "tue", "wed", "thu", "fri"].flatMap((day) => [{ day, open: "09:00", close: "12:30" }, { day, open: "13:30", close: "17:00" }]),
      { day: "sat", open: "10:00", close: "12:00" },
      { day: "sun", open: "10:00", close: "12:00" },
    ],
    methods: ["instant", "host_confirms", "partner_link"],
  });
  // A schedule in another zone than the business's would show hours that read wrong: left out.
  t.cal.state.schedule.timeZone = "Europe/London";
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.hours, undefined);
});
