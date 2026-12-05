/** The chosen appointment reasons as services, the practitioners as staff, the practice and its site as the location. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DR, PRACTICE, REASON, instance } from "./helpers.ts";

test("services: the reasons the practice chose, with the length it gave; no price, since Dentally ties none to a reason", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.services, [
    { id: REASON.exam, name: "Examination", duration_minutes: 20, price: null, bookable_online: true, methods: ["host_confirms"], staff_ids: [DR.patel, DR.lee] },
    { id: REASON.hygiene, name: "Scale and polish", duration_minutes: 30, price: null, bookable_online: true, methods: ["host_confirms"], staff_ids: [DR.patel, DR.lee] },
  ]);
  assert.ok(t.den.calls.filter((c) => c.path === "/appointment_reasons").every((c) => c.query.get("is_active") === "true"));
  const withPage = await t.connect({ booking_url: "https://smile.example/book" });
  // A reason the practice makes inactive in Dentally is no longer offered (read again after a minute).
  t.den.state.reasons[1].is_active = false;
  t.time.advance(61_000);
  assert.deepEqual((await t.bizplug.call("GET", "/v1/services", { token })).json.services.map((s: { id: string }) => s.id), [REASON.exam]);
  assert.deepEqual((await t.bizplug.call("GET", "/v1/services", { token: withPage })).json.services[0].methods, ["host_confirms", "partner_link"]);
});

test("staff: the active practitioners of the chosen site who have a name, their role when Dentally gives one", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/staff", { token });
  assert.deepEqual(r.json.staff, [
    { id: DR.patel, name: "Dr Priya Patel", service_ids: [REASON.exam, REASON.hygiene] },
    { id: DR.lee, name: "Sam Lee", role: "Hygienist", service_ids: [REASON.exam, REASON.hygiene] },
  ]);
  const q = t.den.calls.find((c) => c.path === "/practitioners")!.query;
  assert.deepEqual([q.get("is_active"), q.get("site_id")], ["true", "00000000-0000-4000-8000-000000000001"]);
});

test("location: the practice's time zone, the chosen site's address and opening hours; none with several sites and none chosen", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: PRACTICE,
    name: "Leeds Smile Dental, Leeds Road",
    timezone: "Europe/London",
    address: { line1: "12 Park Row", city: "Leeds", postal_code: "LS1 5HD", country: "GB" },
    phone: "0113 496 0001",
    hours: [...["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "08:30", close: "17:30" })), { day: "sat", open: "09:00", close: "12:00" }],
    methods: ["host_confirms"],
  });
  const any = await t.connect({ site: "" });
  const l = (await t.bizplug.call("GET", "/v1/location", { token: any })).json;
  assert.deepEqual([l.name, l.hours, l.address.city, l.website], ["Leeds Smile Dental", undefined, "Leeds", "https://smile.example"], "the practice's own address and website");
});
