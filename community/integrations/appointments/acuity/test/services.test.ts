/** Acuity appointment types as appt/1 services, its calendars as staff, and the account as a location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("services: length, category, a price only where Acuity states one, how each is booked, and who gives it", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.services.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(by["101"], { id: "101", name: "Check-up and cleaning", description: "Exam, scale and polish.", category: "Dental care", duration_minutes: 45, price: null, bookable_online: true, methods: ["instant"], staff_ids: ["1", "2"] }, '"0.00" is no price, not free; an optional question and a hidden form ask nothing');
  assert.deepEqual(by["102"], { id: "102", name: "Implant consultation", category: "Implants", duration_minutes: 30, price: 8500, currency: "EUR", bookable_online: true, methods: ["partner_link"], staff_ids: ["1"] }, "priced: booked on the business's page, where it pays as the business set it up");
  assert.deepEqual([by["103"].bookable_online, by["103"].methods], [false, undefined], "a class: described, not booked here");
  assert.deepEqual(by["105"].methods, ["partner_link"], "a required intake question: the page asks it");
  assert.equal(by["104"], undefined, "private");
  assert.equal(by["106"], undefined, "deleted");
});

test("paid_types=visit: a priced type is booked here, paid at the visit", async () => {
  const t = instance();
  const token = await t.connect({ paid_types: "visit" });
  const implant = (await t.bizplug.call("GET", "/v1/services", { token })).json.services.find((s: { id: string }) => s.id === "102");
  assert.deepEqual([implant.price, implant.methods, implant.payment], [8500, ["instant"], "at_business"]);
});

test("a price that cannot be passed on exactly is no price", async () => {
  const t = instance();
  t.acuity.state.types[1].price = "85.005";
  const token = await t.connect();
  const implant = (await t.bizplug.call("GET", "/v1/services", { token })).json.services.find((s: { id: string }) => s.id === "102");
  assert.deepEqual([implant.price, implant.currency, implant.methods], [null, undefined, ["partner_link"]]);
});

test("staff: the calendars of the offered types, with what each gives", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json, { staff: [{ id: "1", name: "Dr. An Peeters", service_ids: ["101", "102", "105"] }, { id: "2", name: "Dr. Jan Claes", service_ids: ["101", "103"] }] });
});

test("location: the account's name, time zone, currency and scheduling page; no hours, which the API does not give", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, { id: "18237465", name: "Studio Dental Gent", timezone: "Europe/Brussels", currency: "EUR", booking_url: "https://studio-dental.as.me/", methods: ["instant", "partner_link"] });
});
