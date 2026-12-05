/** Boulevard's cart menu as appt/1 services and staff, and its location as appt/1's location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSULT, FACIAL, JO, LASER, LOCATION, MIA, MICRONEEDLING, RETIRED, instance } from "./helpers.ts";

test("services: the bookable items of the menu, a length, a price only where Boulevard states one for everyone, and who gives each", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.services.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(by[FACIAL], { id: FACIAL, name: "Signature Facial", description: "Cleanse, exfoliate and hydrate.", category: "Facials", duration_minutes: 60, price: 15000, currency: "USD", bookable_online: true, methods: ["instant"], payment: "at_business", staff_ids: [MIA, JO] });
  assert.deepEqual(by[LASER], { id: LASER, name: "Laser Hair Removal, Small Area", category: "Laser", duration_minutes: 45, price: null, bookable_online: true, methods: ["instant"], payment: "at_business", staff_ids: [MIA, JO] }, "a price and a length per person: no one price, the shortest length");
  assert.deepEqual([by[CONSULT].price, by[CONSULT].currency], [0, "USD"], "free, as Boulevard says");
  assert.equal(by[RETIRED], undefined, "disabled: not offered");
  assert.equal(by.GIFT_CARD, undefined, "a gift card is not a service");
  assert.ok(by[MICRONEEDLING], "a service with a booking question is listed; its quote says how it is booked");
  const menu = t.blvd.calls.find((c) => c.op === "createCart")!;
  assert.deepEqual(menu.variables, { input: { locationId: LOCATION } });
});

test("without a currency the business named, no price: Boulevard's Money names none", async () => {
  const t = instance();
  const token = await t.connect({ currency: "" });
  const facial = (await t.bizplug.call("GET", "/v1/services", { token })).json.services.find((s: { id: string }) => s.id === FACIAL);
  assert.deepEqual([facial.price, facial.currency], [null, undefined]);
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.currency, undefined);
});

test("a card required at checkout: every service is booked on the business's own page", async () => {
  const t = instance();
  t.blvd.state.paymentInfoRequired = true;
  const token = await t.connect();
  const facial = (await t.bizplug.call("GET", "/v1/services", { token })).json.services.find((s: { id: string }) => s.id === FACIAL);
  assert.deepEqual([facial.methods, facial.payment], [["partner_link"], "on_booking_page"]);
});

test("staff: the people the services' staff variants name, with the services each gives", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json.staff, [
    { id: MIA, name: "Mia R.", role: "Nurse Injector", service_ids: [FACIAL, LASER, CONSULT] },
    { id: JO, name: "Jo K.", role: "Esthetician", service_ids: [FACIAL, LASER, MICRONEEDLING] },
  ]);
});

test("location: the location's name, time zone, address, phone, website, hours (Sunday first in Boulevard) and the booking page", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: LOCATION,
    name: "Glow Med Spa Santa Monica",
    timezone: "America/Los_Angeles",
    currency: "USD",
    address: { line1: "100 Ocean Ave", city: "Santa Monica", postal_code: "90401", country: "US" },
    phone: "+13105550101",
    website: "https://glow.example/santa-monica",
    booking_url: "https://glow.example/book",
    hours: [...["tue", "wed", "thu", "fri", "sat"].map((day) => ({ day, open: "09:00", close: "18:00" })), { day: "sun", open: "10:00", close: "16:00" }],
    methods: ["instant"],
  });
  t.blvd.state.locations[0].showLocationHours = false;
  t.time.advance(61_000);
  assert.equal((await t.bizplug.call("GET", "/v1/location", { token })).json.hours, undefined, "hours the business does not show are not shown");
});
