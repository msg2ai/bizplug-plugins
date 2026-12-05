/** Open times from Acuity's open dates and times: local days read again as instants, across the night the clocks change, in the business's zone or a customer's, with one calendar or any. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids?: string[]; methods: string[] };
const WEEKDAY = ["09:00", "09:45", "10:30", "11:15", "13:30", "14:15", "15:00", "15:45"];

test("availability over a weekend the clocks go forward: open dates first, then each date's times, read from their offsets", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-26&to=2027-03-29", { token });
  assert.equal(r.status, 200, r.text);
  const dates = t.acuity.calls.filter((c) => c.path === "/availability/dates");
  assert.deepEqual(dates.map((c) => c.query), [{ month: "2027-03", appointmentTypeID: "101", timezone: "Europe/Brussels" }]);
  assert.deepEqual(t.acuity.calls.filter((c) => c.path === "/availability/times").map((c) => c.query.date).sort(), ["2027-03-26", "2027-03-27", "2027-03-29"], "Sunday has no open time: not asked");
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/Brussels", 45, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-26").map((s: Slot) => s.local_time), WEEKDAY);
  assert.deepEqual(day("2027-03-26")[0], { start: "2027-03-26T08:00:00Z", end: "2027-03-26T08:45:00Z", date: "2027-03-26", local_time: "09:00", methods: ["instant"] }, "UTC+1");
  assert.deepEqual(day("2027-03-27").map((s: Slot) => [s.local_time, s.start]), [["10:00", "2027-03-27T09:00:00Z"], ["10:45", "2027-03-27T09:45:00Z"]]);
  assert.deepEqual(day("2027-03-29")[0].start, "2027-03-29T07:00:00Z", "UTC+2");
  assert.equal(r.json.slots.length, 18);
});

test("availability across a month's end asks both months' open dates", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-31&to=2027-04-01", { token });
  assert.equal(r.json.slots.length, 16);
  assert.deepEqual(t.acuity.calls.filter((c) => c.path === "/availability/dates").map((c) => c.query.month), ["2027-03", "2027-04"]);
});

test("availability in a customer's time zone: the days are New York's, the times New York's", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-29&timezone=America/New_York", { token });
  assert.equal(r.json.timezone, "America/New_York");
  assert.deepEqual(r.json.slots.map((s: Slot) => s.local_time), ["03:00", "03:45", "04:30", "05:15", "07:30", "08:15", "09:00", "09:45"], "Brussels 09:00 is 03:00 in New York");
  assert.ok(r.json.slots.every((s: Slot) => s.date === "2027-03-29"));
});

test("availability with one person: that calendar only, and the slots say who", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-29&staff=2", { token });
  assert.deepEqual(r.json.slots.map((s: Slot) => s.local_time), ["13:30", "14:15", "15:00", "15:45"]);
  assert.deepEqual(r.json.slots[0].staff_ids, ["2"]);
  assert.ok(t.acuity.calls.filter((c) => c.path.startsWith("/availability")).every((c) => c.query.calendarID === "2"));
});

test("today: Acuity's minimum notice", async () => {
  const t = instance();
  const token = await t.connect();
  const today = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-25", { token });
  assert.deepEqual(today.json.slots.map((s: Slot) => s.local_time), ["13:30", "14:15", "15:00", "15:45"], "11:00 now, two hours' notice");
});

test("availability refuses what cannot be booked online here, and says which", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=9999&from=2027-03-29")).status, 404);
  assert.equal((await ask("service=104&from=2027-03-29")).status, 404, "private");
  assert.match((await ask("service=103&from=2027-03-29")).json.error.message, /not booked online/);
  assert.equal((await ask("service=101&from=2027-03-29&duration=60")).status, 400, "not its length");
  assert.equal((await ask("service=102&from=2027-03-29&staff=2")).status, 400, "not one who gives it");
  assert.equal((await ask("service=101&from=2027-03-29&to=2027-04-12")).status, 400, "15 days");
  assert.deepEqual((await ask("service=105&from=2027-03-29")).json.slots[0].methods, ["partner_link"]);
  t.acuity.fail(503, (c) => c.path === "/availability/times");
  assert.equal((await ask("service=101&from=2027-03-29")).status, 503);
});
