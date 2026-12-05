/** Open times from NexHealth's available slots: the practice's own days, across the night the clocks change, with one provider or any. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: string[] };
const DAY = ["08:00", "09:00", "10:00", "11:00", "13:00", "14:00", "15:00", "16:00"];

test("availability over the weekend the clocks go forward: local times read again from each slot's own offset", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&to=2027-03-15", { token });
  assert.equal(r.status, 200, r.text);
  const ask = t.nex.calls.filter((c) => c.path === "/available_slots").at(-1)!;
  assert.deepEqual([ask.query.get("start_date"), ask.query.get("days"), ask.query.getAll("lids[]"), ask.query.get("appointment_type_id"), ask.query.getAll("pids[]")], ["2027-03-12", "4", ["4512"], "101", []]);
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["America/New_York", 60, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-12").map((s: Slot) => s.local_time), DAY);
  assert.deepEqual(day("2027-03-12")[1], { start: "2027-03-12T14:00:00Z", end: "2027-03-12T15:00:00Z", date: "2027-03-12", local_time: "09:00", staff_ids: ["501", "502"], methods: ["host_confirms", "partner_link"] }, "UTC-5, two providers free");
  assert.deepEqual(day("2027-03-12")[0].staff_ids, ["502"]);
  assert.equal(day("2027-03-13").length + day("2027-03-14").length, 0, "closed at the weekend");
  assert.deepEqual(day("2027-03-15")[1].start, "2027-03-15T13:00:00Z", "UTC-4 after the change");
  assert.equal(r.json.slots.length, 16);
});

test("today: only times still ahead; one provider when asked; a customer's own time zone", async () => {
  const t = instance();
  const token = await t.connect();
  const today = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-11", { token });
  assert.deepEqual(today.json.slots.map((s: Slot) => s.local_time), ["11:00", "13:00", "14:00", "15:00", "16:00"], "10:00 now");
  const lee = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&staff=502", { token });
  assert.deepEqual(t.nex.calls.filter((c) => c.path === "/available_slots").at(-1)!.query.getAll("pids[]"), ["502"]);
  assert.deepEqual(lee.json.slots.map((s: Slot) => s.local_time), ["08:00", "09:00", "10:00", "11:00"]);
  const la = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&timezone=America/Los_Angeles", { token });
  assert.deepEqual([la.json.timezone, la.json.slots[0].local_time, la.json.slots[0].date], ["America/Los_Angeles", "05:00", "2027-03-12"]);
});

test("availability refuses what cannot be booked online here, and says which", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=999&from=2027-03-15")).status, 404);
  assert.match((await ask("service=103&from=2027-03-15")).json.error.message, /not booked online/);
  assert.equal((await ask("service=101&from=2027-03-15&duration=90")).status, 400);
  assert.equal((await ask("service=102&from=2027-03-15&staff=502")).status, 400, "Jo Lee does not give exams");
  assert.equal((await ask("service=101&from=2027-03-15&to=2027-03-30")).status, 400, "16 days");
  t.nex.fail(503, (c) => c.path === "/available_slots");
  assert.equal((await ask("service=101&from=2027-03-15")).status, 503);
  t.nex.fail(429, (c) => c.path === "/available_slots");
  assert.equal((await ask("service=101&from=2027-03-15")).json.error.code, "upstream_unavailable");
});
