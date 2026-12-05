/** Zenoti services, the center and its therapists as appt/1 answers. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANNA, BRAM, CENTER, CONSULT, EYE_MASK, FACIAL, LASER, TRAINING, instance } from "./helpers.ts";

test("services: the online catalog's services, a price only where Zenoti states what the guest pays, and which are booked online", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.services.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(by[FACIAL], { id: FACIAL, name: "Signature facial", description: "Cleanse, peel and mask.", duration_minutes: 60, price: 9500, currency: "EUR", bookable_online: true, methods: ["instant"] }, "sale price including tax, in minor units");
  assert.deepEqual(by[CONSULT], { id: CONSULT, name: "Injectables consultation", duration_minutes: 30, price: null, bookable_online: true, methods: ["instant"] }, "tax added on top: no exact price");
  assert.deepEqual(by[LASER], { id: LASER, name: "Laser hair removal", duration_minutes: 45, price: 12000, currency: "EUR", bookable_online: false }, "catalog can_book false: described, not booked online");
  assert.equal(by[EYE_MASK], undefined, "an add-on is not a service of its own");
  assert.equal(by[TRAINING], undefined, "not shown in the catalog");
  const call = t.zen.calls.find((c) => c.path === `/v1/Centers/${CENTER}/services`)!;
  assert.deepEqual(call.query, { expand: "catalog_info", page: "1", size: "100" });
});

test("a price the business hides, or in another currency than the center's, is no price", async () => {
  const t = instance();
  const token = await t.connect();
  t.zen.state.services[0].catalog_info.show_price = false;
  t.zen.state.services[2].price_info.currency_id = 7;
  t.time.advance(61_000);
  const s = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(s.map((x: { price: number | null }) => x.price), [null, null, null]);
});

test("location: the center's name, its time zone, currency, address, phone and working hours", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: CENTER,
    name: "Lumen Med Spa Amsterdam",
    timezone: "Europe/Berlin",
    currency: "EUR",
    address: { line1: "Herengracht 100", city: "Amsterdam", postal_code: "1015 BS", country: "NL" },
    phone: "+31 20 123 4567",
    hours: [...["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "09:00", close: "18:00" })), { day: "sat", open: "10:00", close: "16:00" }],
    methods: ["instant"],
  });
});

test("staff: therapists enabled for the online catalog, by the name the catalog shows", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json, { staff: [{ id: ANNA, name: "Anna", role: "Aesthetician" }, { id: BRAM, name: "Bram", role: "Aesthetician" }] });
  const call = t.zen.calls.find((c) => c.path.endsWith("/therapists"))!;
  assert.deepEqual(call.query, { date: "2027-03-25" });
});
