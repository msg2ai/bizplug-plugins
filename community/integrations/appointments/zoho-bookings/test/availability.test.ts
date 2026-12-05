/** Open times: one Zoho call per day and staff member, merged, read in the right time zone, within a call budget. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AN, BRAM, CHECKUP, CONSULT, fakeZoho, instance, YOGA } from "./helpers.ts";
import { MAX_SLOT_CALLS } from "../src/app.ts";

const slotsAt = (t: ReturnType<typeof instance>, token: string, q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });

test("availability: each staff member's times merged, as UTC and local times, across the night the clocks change", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-26&to=2027-03-29`);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/Brussels", 45, false]);
  const friday = r.json.slots.filter((s: { date: string }) => s.date === "2027-03-26");
  const monday = r.json.slots.filter((s: { date: string }) => s.date === "2027-03-29");
  assert.deepEqual(friday[0], { start: "2027-03-26T08:00:00Z", end: "2027-03-26T08:45:00Z", date: "2027-03-26", local_time: "09:00", staff_ids: [AN, BRAM], methods: ["instant"] }, "winter time: UTC+1");
  assert.deepEqual(monday[0], { start: "2027-03-29T07:00:00Z", end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", staff_ids: [AN, BRAM], methods: ["instant"] }, "summer time: UTC+2");
  assert.deepEqual(monday.map((s: { local_time: string }) => s.local_time), ["09:00", "09:45", "10:30", "11:15", "12:00", "13:30", "14:15", "15:00", "15:45"]);
  assert.deepEqual(monday.find((s: { local_time: string }) => s.local_time === "12:00").staff_ids, [BRAM]);
  assert.equal(r.json.slots.filter((s: { date: string }) => s.date === "2027-03-27" || s.date === "2027-03-28").length, 0, "no times at the weekend");
  const asked = t.zoho.calls.filter((c) => c.path === "availableslots");
  assert.ok(asked.some((c) => c.query.selected_date === "29-Mar-2027" && c.query.staff_id === BRAM && c.query.service_id === CHECKUP), "dd-MMM-yyyy, one date and one staff member per call");
});

test("availability: one staff member, another time zone, a 12-hour account, and what is refused", async () => {
  const zoho = fakeZoho();
  zoho.state.twelveHour = true;
  const t = instance({ zoho });
  const token = await t.connect();
  const bram = await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-29&staff=${BRAM}`);
  assert.deepEqual(bram.json.slots.map((s: { local_time: string; staff_ids: string[] }) => `${s.local_time} ${s.staff_ids}`), ["09:00 " + BRAM, "09:45 " + BRAM, "10:30 " + BRAM, "11:15 " + BRAM, "12:00 " + BRAM]);
  const ny = await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-29&timezone=America/New_York`);
  assert.deepEqual([ny.json.timezone, ny.json.slots[0].date, ny.json.slots[0].local_time, ny.json.slots[0].start], ["America/New_York", "2027-03-29", "03:00", "2027-03-29T07:00:00Z"]);
  assert.equal(ny.json.slots.length, 9, "the New York day holds the Brussels Monday's times only");
  assert.equal((await slotsAt(t, token, `service=${CONSULT}&from=2027-03-29&staff=${BRAM}`)).status, 400, "Bram does not give consultations");
  assert.equal((await slotsAt(t, token, `service=${YOGA}&from=2027-03-29`)).status, 400, "a class is not booked online");
  assert.equal((await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-29&duration=30`)).status, 400);
  assert.equal((await slotsAt(t, token, `service=999&from=2027-03-29`)).status, 404);
});

test("availability: fourteen days with two staff members fit the call budget; a longer reach says more", async () => {
  const t = instance();
  const token = await t.connect();
  const before = t.zoho.calls.length;
  const r = await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-29&to=2027-04-11`);
  assert.equal(r.json.more, false);
  assert.equal(t.zoho.calls.slice(before).filter((c) => c.path === "availableslots").length, MAX_SLOT_CALLS);
  const ny = await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-29&to=2027-04-11&timezone=America/New_York`);
  assert.equal(ny.json.more, true, "fifteen Brussels days would be needed: the last is left out and said so");
  assert.ok(ny.json.slots.every((s: { start: string }) => s.start < "2027-04-11T22:00:00Z"));
});

test("availability: Zoho refusing one staff member's day is a day without their times; Zoho down is a 503", async () => {
  const t = instance();
  const token = await t.connect();
  t.zoho.fail(400, (c) => c.path === "availableslots" && c.query.staff_id === AN, 1);
  const r = await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-29`);
  assert.deepEqual(r.json.slots.map((s: { local_time: string }) => s.local_time), ["09:00", "09:45", "10:30", "11:15", "12:00"]);
  t.zoho.fail(503, (c) => c.path === "availableslots", 1);
  assert.equal((await slotsAt(t, token, `service=${CHECKUP}&from=2027-03-30`)).status, 503);
});
