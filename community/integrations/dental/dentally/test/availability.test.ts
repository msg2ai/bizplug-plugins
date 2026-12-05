/** Open times from Dentally's practitioner availabilities: free slots cut into starts of the service's length, local days read as UTC instants across the night the clocks change, a week at a time. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DR, REASON, instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: string[] };
const asks = (t: ReturnType<typeof instance>) => t.den.calls.filter((c) => c.path === "/practitioners/availabilities");

test("availability over the weekend the clocks go forward: each practitioner's free time cut into 20-minute starts, local times read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${REASON.exam}&from=2027-03-26&to=2027-03-29`, { token });
  assert.equal(r.status, 200, r.text);
  const q = asks(t).at(-1)!.query;
  assert.deepEqual([q.get("date_from"), q.get("date_to"), q.getAll("practitioner_ids[]"), q.get("limit")], ["2027-03-26", "2027-03-29", [DR.patel, DR.lee], "100"]);
  assert.equal(asks(t).at(-1)!.headers["dentally-api-version"], "2026-01-01");
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/London", 20, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-26")[0], { start: "2027-03-26T09:00:00Z", end: "2027-03-26T09:20:00Z", date: "2027-03-26", local_time: "09:00", staff_ids: [DR.patel], methods: ["host_confirms"] }, "GMT");
  assert.equal(day("2027-03-26").length, 20, "09:00 to 12:00 and 13:30 to 16:30");
  assert.deepEqual(day("2027-03-27").map((s: Slot) => s.local_time), ["09:00", "09:20", "09:40", "10:00", "10:20", "10:40"]);
  assert.deepEqual(day("2027-03-28").map((s: Slot) => [s.local_time, s.start]), [["10:00", "2027-03-28T09:00:00Z"], ["10:20", "2027-03-28T09:20:00Z"], ["10:40", "2027-03-28T09:40:00Z"]], "British Summer Time from 01:00");
  const monday = day("2027-03-29");
  assert.deepEqual([monday[0].start, monday[0].staff_ids], ["2027-03-29T08:00:00Z", [DR.patel, DR.lee]], "both free at 09:00 BST");
  assert.deepEqual(monday.find((s: Slot) => s.local_time === "12:00").staff_ids, [DR.patel], "the hygienist's morning ends at 12:00");
});

test("one practitioner; 14 days asked a week at a time; today from now; a customer's own time zone", async () => {
  const t = instance();
  const token = await t.connect();
  const lee = await t.bizplug.call("GET", `/v1/availability?service=${REASON.hygiene}&from=2027-03-29&staff=${DR.lee}`, { token });
  assert.deepEqual(lee.json.slots.map((s: Slot) => s.local_time), ["09:00", "09:30", "10:00", "10:30", "11:00", "11:30"]);
  assert.deepEqual(asks(t).at(-1)!.query.getAll("practitioner_ids[]"), [DR.lee]);
  const before = asks(t).length;
  const two = await t.bizplug.call("GET", `/v1/availability?service=${REASON.exam}&from=2027-03-26&to=2027-04-08`, { token });
  assert.equal(two.status, 200, two.text);
  assert.deepEqual(asks(t).slice(before).map((c) => [c.query.get("date_from"), c.query.get("date_to")]), [["2027-03-26", "2027-04-01"], ["2027-04-02", "2027-04-08"]]);
  const today = await t.bizplug.call("GET", `/v1/availability?service=${REASON.exam}&from=2027-03-25`, { token });
  assert.equal(today.json.slots[0].local_time, "10:00", "nothing before now");
  const ny = await t.bizplug.call("GET", `/v1/availability?service=${REASON.exam}&from=2027-03-29&timezone=America/New_York`, { token });
  assert.equal(ny.json.timezone, "America/New_York");
  assert.deepEqual([ny.json.slots[0].date, ny.json.slots[0].local_time], ["2027-03-29", "04:00"], "09:00 in Leeds");
});

test("availability refuses what is not offered here, and fails closed when Dentally does", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask(`service=${REASON.emergency}&from=2027-03-29`)).status, 404, "not chosen");
  assert.equal((await ask(`service=${REASON.exam}&from=2027-03-29&duration=30`)).status, 400);
  assert.equal((await ask(`service=${REASON.exam}&from=2027-03-29&staff=${DR.york}`)).status, 404, "another site's practitioner");
  assert.equal((await ask(`service=${REASON.exam}&from=2027-03-29&to=2027-04-12`)).status, 400, "15 days");
  t.den.fail(503, (c) => c.path === "/practitioners/availabilities");
  assert.equal((await ask(`service=${REASON.exam}&from=2027-03-29`)).status, 503);
  t.den.fail(429, (c) => c.path === "/practitioners/availabilities");
  assert.equal((await ask(`service=${REASON.exam}&from=2027-03-29`)).status, 503);
});
