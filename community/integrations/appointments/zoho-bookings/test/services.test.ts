/** Services, staff and the business, as Zoho Bookings gives them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AN, BRAM, CHECKUP, CONSULT, instance, PANEL, YOGA } from "./helpers.ts";
import { minutesOf, slotMinutes, readZohoDateTime, zohoDateTime } from "../src/services.ts";

test("services: one-to-one appointment services are bookable with their staff; classes and collective ones are listed only", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.services, [
    { id: CHECKUP, name: "Check-up and cleaning", description: "Exam, scale and polish.", duration_minutes: 45, price: 6500, currency: "EUR", bookable_online: true, methods: ["instant"], staff_ids: [AN, BRAM] },
    { id: CONSULT, name: "Implant consultation", duration_minutes: 30, price: null, bookable_online: true, methods: ["instant"], staff_ids: [AN] },
    { id: YOGA, name: "Brushing class for kids", duration_minutes: 60, price: null, bookable_online: false },
    { id: PANEL, name: "Treatment plan panel", duration_minutes: 60, price: null, bookable_online: false },
  ]);
  const only = await t.connect({ services: `${CONSULT}` });
  assert.deepEqual((await t.bizplug.call("GET", "/v1/services", { token: only })).json.services.map((s: { id: string }) => s.id), [CONSULT], "only the services the business chose");
  assert.equal((await t.bizplug.call("GET", `/v1/availability?service=${CHECKUP}&from=2027-03-29`, { token: only })).status, 404);
});

test("staff: the name the business shows, the designation and the services each gives; nothing more", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json, { staff: [{ id: AN, name: "Dr. An Peeters", role: "Dentist", service_ids: [CHECKUP, CONSULT] }, { id: BRAM, name: "Bram Claes", role: "Hygienist", service_ids: [CHECKUP] }] });
});

test("status, and the account read once a minute", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(r.json, { ok: true, label: "Zoho Bookings: Studio Dental Gent (4 services)", services: 4, billing: { state: "free" } });
  const reads = () => t.zoho.calls.filter((c) => c.path === "services").length;
  const n = reads();
  await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(reads(), n);
  t.time.advance(61_000);
  await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(reads(), n + 1);
});

test("Zoho's formats: lengths, slot times in either time format, local date-times across the clocks changing", () => {
  assert.deepEqual(["30 mins", "1 hour", "1 hour 30 mins", "2 hrs", "45 min", "", "soon"].map(minutesOf), [30, 60, 90, 120, 45, null, null]);
  assert.deepEqual(["09:00", "17:30", "07:00 AM", "12:15 PM", "12:00 AM", "1:05 pm", "25:00", "13:00 PM"].map(slotMinutes), [540, 1050, 420, 735, 0, 785, null, null]);
  assert.equal(zohoDateTime(Date.parse("2027-03-29T07:00:00Z"), "Europe/Brussels"), "29-Mar-2027 09:00:00");
  assert.equal(readZohoDateTime("29-Mar-2027 09:00:00", "Europe/Brussels"), Date.parse("2027-03-29T07:00:00Z"));
  assert.equal(readZohoDateTime("26-Mar-2027 09:00:00", "Europe/Brussels"), Date.parse("2027-03-26T08:00:00Z"));
  assert.ok(Number.isNaN(readZohoDateTime("28-Mar-2027 02:30:00", "Europe/Brussels")), "a time the clocks skipped");
  assert.ok(Number.isNaN(readZohoDateTime("2027-03-29 09:00:00", "Europe/Brussels")));
});
