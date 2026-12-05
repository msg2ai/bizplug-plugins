/** NexHealth appointment types as appt/1 services, its providers as staff, the location as the business. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("services: length, no price (NexHealth states none), who gives each, and how each is booked", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.services, [
    { id: "101", name: "Cleaning", duration_minutes: 60, price: null, bookable_online: true, methods: ["host_confirms", "partner_link"], staff_ids: ["501", "502"] },
    { id: "102", name: "New patient exam", duration_minutes: 60, price: null, bookable_online: true, methods: ["host_confirms", "partner_link"], staff_ids: ["501"] },
    { id: "103", name: "Emergency visit", duration_minutes: 30, price: null, bookable_online: false },
    { id: "104", name: "Whitening consultation", duration_minutes: 30, price: null, bookable_online: true, methods: ["host_confirms", "partner_link"], staff_ids: ["501"] },
  ]);
  const types = t.nex.calls.find((c) => c.path === "/appointment_types")!;
  assert.equal(types.query.get("location_id"), "4512");
});

test("without a booking page, appointments are only made in NexHealth; the business may offer only some types", async () => {
  const t = instance();
  const token = await t.connect({ booking_url: "", appointment_types: "104, 101" });
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { id: string; methods: string[] }) => [s.id, s.methods]), [["101", ["host_confirms"]], ["104", ["host_confirms"]]]);
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=102&from=2027-03-15", { token })).status, 404, "not one it chose");
});

test("staff: the providers bookable online at the location, and what each gives", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json, { staff: [{ id: "501", name: "Dr. An Peeters", service_ids: ["101", "102", "104"] }, { id: "502", name: "Jo Lee, RDH", service_ids: ["101"] }] });
  const asked = t.nex.calls.find((c) => c.path === "/providers")!;
  assert.deepEqual([asked.query.get("requestable"), asked.query.get("location_id")], ["true", "4512"]);
});

test("location: the office's name, address, phone and time zone, its booking page, and how it books", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: "4512",
    name: "Bright Smiles Dental",
    timezone: "America/New_York",
    address: { line1: "120 Main St", line2: "Suite 2", city: "Springfield", postal_code: "07081", country: "US" },
    phone: "9735550100",
    booking_url: "https://brightsmiles.example/book",
    methods: ["host_confirms", "partner_link"],
  });
});
