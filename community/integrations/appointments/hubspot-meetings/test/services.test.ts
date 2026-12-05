/** HubSpot scheduling pages as appt/1 services, and the account as a location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("services: one per scheduling page, its lengths, no price, and how each is booked", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.services.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(by["3101"], { id: "3101", name: "Discovery call", duration_minutes: 30, durations: [30, 60], price: null, bookable_online: true, methods: ["instant"] });
  assert.deepEqual(by["3102"], { id: "3102", name: "Strategy session", duration_minutes: 45, price: null, bookable_online: true, methods: ["host_confirms"] }, "offline: HubSpot cannot read the calendar, the user confirms");
  assert.deepEqual(by["3103"], { id: "3103", name: "Paid workshop", duration_minutes: 120, price: null, bookable_online: true, methods: ["partner_link"], payment: "on_booking_page" }, "a payment link: booked and paid on HubSpot's page");
  assert.deepEqual(by["3104"].methods, ["partner_link"], "a required question of the business's own");
  assert.deepEqual(by["3105"].methods, ["partner_link"], "consent the customer must tick themselves");
  assert.deepEqual(by["3106"].methods, ["instant"], "a required phone number is sent; implicit consent needs no box");
});

test("location: the account's id and time zone, the scheduling pages' branding; no hours (HubSpot keeps them per page)", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: "4410",
    name: "Northwind Consulting",
    timezone: "America/New_York",
    address: { line1: "40 Fremont St, #2", city: "Somerville", postal_code: "02145", country: "US" },
    website: "https://northwind.example",
    methods: ["instant", "host_confirms", "partner_link"],
  });
});
