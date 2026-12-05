/** Mindbody session types as appt/1 services, its appointment staff, and the site and location as the location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("services: appointment session types bookable online, their default length, no price (Mindbody prices through pricing options), booked at once", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.services, [
    { id: "101", name: "Signature facial", description: "Cleanse, exfoliate and mask.", category: "Facials", duration_minutes: 60, price: null, bookable_online: true, methods: ["instant"] },
    { id: "102", name: "Botox consultation", category: "Injectables", duration_minutes: 30, price: null, bookable_online: true, methods: ["instant"] },
    { id: "103", name: "Deep tissue massage", category: "Massage", duration_minutes: 90, price: null, bookable_online: true, methods: ["instant"] },
  ]);
  const ask = t.mb.calls.find((c) => c.path === "/site/sessiontypes")!;
  assert.equal(ask.query["request.onlineOnly"], "true");
});

test("services: a business that reviews requests gets host_confirms everywhere", async () => {
  const t = instance();
  const token = await t.connect({ confirmation: "request" });
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.ok(services.every((s: { methods: string[] }) => s.methods.join() === "host_confirms"));
  assert.deepEqual((await t.bizplug.call("GET", "/v1/location", { token })).json.methods, ["host_confirms"]);
});

test("staff: the location's appointment instructors, by the name clients see", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json, { staff: [{ id: "11", name: "Maya" }, { id: "12", name: "Jordan Lee" }] });
  const ask = t.mb.calls.find((c) => c.path === "/staff/staff")!;
  assert.deepEqual([ask.query["request.filters"], ask.query["request.locationId"]], ["AppointmentInstructor", "1"]);
});

test("location: the site's name, time zone (Mindbody's Windows name read as IANA) and country, the location's address and phone", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: "1",
    name: "Lotus Med Spa, Downtown",
    timezone: "America/Los_Angeles",
    address: { line1: "100 Main St", line2: "Suite 2", city: "San Luis Obispo", postal_code: "93401", country: "US" },
    phone: "+1 805 555 0100",
    methods: ["instant"],
  });
});
