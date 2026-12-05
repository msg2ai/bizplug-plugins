/** Open times from Cal.com's slots: local days asked for as UTC instants, across the night the clocks change, in the business's zone or a customer's. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; methods: string[] };
const WEEKDAY = ["09:00", "09:45", "10:30", "11:15", "13:30", "14:15", "15:00", "15:45"];

test("availability over a weekend the clocks go forward: each local day asked for exactly, local times read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=1201&from=2027-03-26&to=2027-03-29", { token });
  assert.equal(r.status, 200, r.text);
  const ask = t.cal.calls.filter((c) => c.path === "/slots").at(-1)!;
  assert.deepEqual(
    { version: ask.version, ...ask.query },
    { version: "2024-09-04", eventTypeId: "1201", start: "2027-03-25T23:00:00Z", end: "2027-03-29T21:59:59Z", timeZone: "Europe/Brussels", format: "range" },
    "Friday 00:00 winter time to Monday 24:00 summer time",
  );
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/Brussels", 45, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-26").map((s: Slot) => s.local_time), WEEKDAY);
  assert.deepEqual(day("2027-03-26")[0], { start: "2027-03-26T08:00:00Z", end: "2027-03-26T08:45:00Z", date: "2027-03-26", local_time: "09:00", methods: ["instant"] }, "UTC+1");
  assert.deepEqual(day("2027-03-27").map((s: Slot) => [s.local_time, s.start]), [["10:00", "2027-03-27T09:00:00Z"], ["10:45", "2027-03-27T09:45:00Z"]]);
  assert.deepEqual(day("2027-03-28").map((s: Slot) => [s.local_time, s.start]), [["10:00", "2027-03-28T08:00:00Z"], ["10:45", "2027-03-28T08:45:00Z"]], "the 23-hour day: UTC+2 from 03:00");
  assert.deepEqual(day("2027-03-29")[0].start, "2027-03-29T07:00:00Z", "UTC+2");
  assert.equal(r.json.slots.length, 20);

  await t.bizplug.call("GET", "/v1/availability?service=1201&from=2027-03-28", { token });
  const sunday = t.cal.calls.filter((c) => c.path === "/slots").at(-1)!.query;
  assert.deepEqual([sunday.start, sunday.end], ["2027-03-27T23:00:00Z", "2027-03-28T21:59:59Z"], "23 hours, not 24");
});

test("availability in a customer's time zone: the days are New York's, the times New York's", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=1201&from=2027-03-29&timezone=America/New_York", { token });
  assert.equal(r.json.timezone, "America/New_York");
  const q = t.cal.calls.filter((c) => c.path === "/slots").at(-1)!.query;
  assert.deepEqual([q.start, q.end, q.timeZone], ["2027-03-29T04:00:00Z", "2027-03-30T03:59:59Z", "America/New_York"]);
  assert.deepEqual(r.json.slots.map((s: Slot) => s.local_time), ["03:00", "03:45", "04:30", "05:15", "07:30", "08:15", "09:00", "09:45"], "Brussels 09:00 is 03:00 in New York");
  assert.ok(r.json.slots.every((s: Slot) => s.date === "2027-03-29"));
});

test("today: Cal.com's minimum notice; a policy that asks the business to confirm at short notice shows per time", async () => {
  const t = instance();
  const token = await t.connect();
  const today = await t.bizplug.call("GET", "/v1/availability?service=1201&from=2027-03-25", { token });
  assert.deepEqual(today.json.slots.map((s: Slot) => s.local_time), ["13:30", "14:15", "15:00", "15:45"], "11:00 now, two hours' notice");
  const urgent = await t.bizplug.call("GET", "/v1/availability?service=1204&from=2027-03-25&to=2027-03-29", { token });
  const first = urgent.json.slots[0];
  assert.deepEqual([first.date, first.local_time, first.methods], ["2027-03-25", "11:00", ["host_confirms"]], "within 24 hours, no minimum notice");
  assert.deepEqual(urgent.json.slots.find((s: Slot) => s.date === "2027-03-29").methods, ["instant"]);
});

test("availability refuses what cannot be booked online here, and says which", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=9999&from=2027-03-29")).status, 404);
  assert.equal((await ask("service=1205&from=2027-03-29")).status, 404, "hidden");
  assert.match((await ask("service=1206&from=2027-03-29")).json.error.message, /not booked online/);
  assert.equal((await ask("service=1202&from=2027-03-29&duration=45")).status, 400, "not one of its lengths");
  assert.equal((await ask("service=1201&from=2027-03-29&staff=7")).status, 400, "no staff in this adapter");
  assert.equal((await ask("service=1201&from=2027-03-29&to=2027-04-12")).status, 400, "15 days");
  const longer = await ask("service=1202&from=2027-03-29&duration=60");
  assert.deepEqual([longer.json.duration_minutes, longer.json.slots[0].end], [60, "2027-03-29T08:00:00Z"]);
  assert.equal(t.cal.calls.filter((c) => c.path === "/slots").at(-1)!.query.duration, "60");
  assert.deepEqual((await ask("service=1207&from=2027-03-29")).json.slots[0].methods, ["partner_link"]);
  t.cal.fail(503, (c) => c.path === "/slots");
  assert.deepEqual([(await ask("service=1201&from=2027-03-29")).status], [503]);
});
