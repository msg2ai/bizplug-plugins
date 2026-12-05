/** Open times from Mindbody's bookable items: the site's local times read across the night the clocks change, the business's start times, staff, masked names. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; methods: string[]; staff_ids?: string[] };
const halfHours = (from: string, last: string) => {
  const out: string[] = [];
  for (let m = Number(from.slice(0, 2)) * 60 + Number(from.slice(3)); m <= Number(last.slice(0, 2)) * 60 + Number(last.slice(3)); m += 30) out.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${m % 60 ? "30" : "00"}`);
  return out;
};

test("availability over the weekend the clocks go forward: local days asked in the site's time, local times read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&to=2027-03-15", { token });
  assert.equal(r.status, 200, r.text);
  const ask = t.mb.calls.filter((c) => c.path === "/appointment/bookableitems").at(-1)!;
  assert.deepEqual(
    [ask.query["request.sessionTypeIds"], ask.query["request.locationIds"], ask.query["request.startDate"], ask.query["request.endDate"]],
    ["101", "1", "2027-03-12T00:00:00", "2027-03-15T23:59:59"],
    "Mindbody reads the site's local time, without an offset",
  );
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["America/Los_Angeles", 60, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-12").map((s: Slot) => s.local_time), halfHours("09:00", "17:00"), "Maya 9 to 17, Jordan 10 to 18");
  assert.deepEqual(day("2027-03-12")[0], { start: "2027-03-12T17:00:00Z", end: "2027-03-12T18:00:00Z", date: "2027-03-12", local_time: "09:00", methods: ["instant"], staff_ids: ["11"] }, "UTC-8");
  assert.deepEqual(day("2027-03-12")[2].staff_ids, ["11", "12"]);
  assert.deepEqual(day("2027-03-13")[0].start, "2027-03-13T18:00:00Z", "Saturday, Jordan only, UTC-8");
  assert.deepEqual(day("2027-03-14")[0].start, "2027-03-14T17:00:00Z", "Sunday, 10:00 summer time: UTC-7");
  assert.deepEqual(day("2027-03-15").map((s: Slot) => s.local_time), halfHours("09:00", "16:00"), "Monday, Maya only");
  assert.ok(t.mb.calls.some((c) => c.path === "/appointment/activesessiontimes" && c.query["request.sessionTypeIds"] === "101"));
});

test("availability: one person; a masked name is not shown; today only after now; a customer's time zone; refusals", async () => {
  const t = instance();
  const token = await t.connect();
  const jordan = (await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&staff=12", { token })).json;
  assert.ok(jordan.slots.every((s: Slot) => s.staff_ids?.join() === "12"));
  assert.equal(t.mb.calls.filter((c) => c.path === "/appointment/bookableitems").at(-1)!.query["request.staffIds"], "12");
  const massage = (await t.bizplug.call("GET", "/v1/availability?service=103&from=2027-03-12", { token })).json;
  assert.ok(massage.slots.length > 0);
  assert.ok(massage.slots.every((s: Slot) => s.staff_ids === undefined), "Jordan's name is masked for massages");
  const today = (await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-11", { token })).json;
  assert.equal(today.slots[0].local_time, "09:30", "it is 09:00 now");
  const ny = (await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&timezone=America/New_York", { token })).json;
  assert.deepEqual([ny.timezone, ny.slots[0].local_time, ny.slots[0].date], ["America/New_York", "12:00", "2027-03-12"]);
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=104&from=2027-03-12", { token })).status, 404, "not bookable online: not offered");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&staff=99", { token })).status, 400);
  assert.equal((await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-12&duration=90", { token })).status, 400);
});

test("availability: a booked time is not open; without the business's start times, each session length from the window", async () => {
  const t = instance();
  const token = await t.connect();
  t.mb.state.appointments.push({ Id: 1, Status: "Booked", StaffId: 11, SessionTypeId: 102, StartDateTime: "2027-03-15T10:00:00", EndDateTime: "2027-03-15T11:00:00" });
  const monday = (await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-15", { token })).json.slots.map((s: Slot) => s.local_time);
  assert.deepEqual(monday, ["09:00", ...halfHours("11:00", "16:00")]);
  t.mb.state.startTimes = [];
  t.time.advance(61_000);
  const plain = (await t.bizplug.call("GET", "/v1/availability?service=101&from=2027-03-15", { token })).json.slots.map((s: Slot) => s.local_time);
  assert.deepEqual(plain, ["09:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00"]);
});
