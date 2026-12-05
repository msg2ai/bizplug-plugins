/** Open times from Calendly's available times: local days asked for as UTC instants, across the night the clocks change, never in the past. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; methods: string[] };
const WEEKDAY = ["09:00", "09:45", "10:30", "11:15", "13:30", "14:15", "15:00", "15:45"];
const times = (t: ReturnType<typeof instance>) => t.cal.calls.filter((c) => c.path === "/event_type_available_times");

test("availability over a weekend the clocks go forward: each local day asked for exactly, local times read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=CHECKUP000000001&from=2027-03-26&to=2027-03-29", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(times(t).at(-1)!.query, { event_type: "https://api.calendly.com/event_types/CHECKUP000000001", start_time: "2027-03-25T23:00:00Z", end_time: "2027-03-29T22:00:00Z" }, "Friday 00:00 winter time to Monday 24:00 summer time");
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/Brussels", 45, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-26").map((s: Slot) => s.local_time), WEEKDAY);
  assert.deepEqual(day("2027-03-26")[0], { start: "2027-03-26T08:00:00Z", end: "2027-03-26T08:45:00Z", date: "2027-03-26", local_time: "09:00", methods: ["instant"] }, "UTC+1");
  assert.deepEqual(day("2027-03-28").map((s: Slot) => [s.local_time, s.start]), [["10:00", "2027-03-28T08:00:00Z"], ["10:45", "2027-03-28T08:45:00Z"]], "the 23-hour day: UTC+2 from 03:00");
  assert.equal(day("2027-03-29")[0].start, "2027-03-29T07:00:00Z", "UTC+2");
  assert.equal(r.json.slots.length, 20);
});

test("availability in a customer's time zone: the days are New York's, the times New York's", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=CHECKUP000000001&from=2027-03-29&timezone=America/New_York", { token });
  assert.equal(r.json.timezone, "America/New_York");
  const q = times(t).at(-1)!.query;
  assert.deepEqual([q.start_time, q.end_time], ["2027-03-29T04:00:00Z", "2027-03-30T04:00:00Z"]);
  assert.deepEqual(r.json.slots.map((s: Slot) => s.local_time), ["03:00", "03:45", "04:30", "05:15", "07:30", "08:15", "09:00", "09:45"], "Brussels 09:00 is 03:00 in New York");
});

test("today: Calendly is never asked for a start in the past", async () => {
  const t = instance();
  const token = await t.connect();
  const today = await t.bizplug.call("GET", "/v1/availability?service=CHECKUP000000001&from=2027-03-25", { token });
  assert.equal(today.status, 200, today.text);
  assert.equal(times(t).at(-1)!.query.start_time, "2027-03-25T10:01:00Z", "a minute after now, not local midnight");
  assert.deepEqual(today.json.slots.map((s: Slot) => s.local_time), ["11:15", "13:30", "14:15", "15:00", "15:45"]);
  const yesterday = await t.bizplug.call("GET", "/v1/availability?service=CHECKUP000000001&from=2027-03-24", { token });
  assert.deepEqual([yesterday.status, yesterday.json.slots], [200, []], "a day already over: no call, no times");
});

test("availability refuses what cannot be booked online here, and says which", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=NOPE&from=2027-03-29")).status, 404);
  assert.equal((await ask("service=WHITENING0000001&from=2027-03-29")).status, 404, "paid: not offered");
  assert.match((await ask("service=CLASS00000000001&from=2027-03-29")).json.error.message, /not booked online/);
  assert.equal((await ask("service=CHECKUP000000001&from=2027-03-29&duration=60")).status, 400, "Calendly books one length");
  assert.equal((await ask("service=CHECKUP000000001&from=2027-03-29&staff=7")).status, 400, "no staff in this adapter");
  assert.equal((await ask("service=CHECKUP000000001&from=2027-03-29&to=2027-04-12")).status, 400, "15 days");
  assert.deepEqual((await ask("service=INTAKE0000000001&from=2027-03-29")).json.slots[0].methods, ["partner_link"]);
  t.cal.fail(500, (c) => c.path === "/event_type_available_times");
  assert.equal((await ask("service=CHECKUP000000001&from=2027-03-29")).status, 503);
  t.cal.fail(429, (c) => c.path === "/event_type_available_times");
  const limited = await ask("service=CHECKUP000000001&from=2027-03-29");
  assert.deepEqual([limited.status, limited.headers.get("retry-after")], [503, "30"]);
});
