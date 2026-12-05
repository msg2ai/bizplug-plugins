/** Appointment types as services, providers as staff, the practice as a location, and Open Dental's open periods as open times. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: string[] };

test("services: visible appointment types with a time pattern; no price, because Open Dental states none for a type", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.services, [
    { id: "1", name: "Check-up and cleaning", duration_minutes: 45, price: null, bookable_online: true, methods: ["host_confirms"] },
    { id: "2", name: "New patient exam", duration_minutes: 40, price: null, bookable_online: true, methods: ["host_confirms"] },
  ]);
  const calls = t.od.calls.filter((c) => c.path === "/appointmenttypes").length;
  await t.bizplug.call("GET", "/v1/services", { token });
  assert.equal(t.od.calls.filter((c) => c.path === "/appointmenttypes").length, calls, "kept ten minutes: Open Dental allows one request a second");
});

test("staff: active, visible providers who are people; location: the practice's title, the time zone it gave", async () => {
  const t = instance();
  const token = await t.connect();
  assert.deepEqual((await t.bizplug.call("GET", "/v1/staff", { token })).json, { staff: [{ id: "1", name: "Dr. Maria Lopez" }, { id: "2", name: "Bruce Bently" }] });
  const loc = (await t.bizplug.call("GET", "/v1/location", { token })).json;
  assert.match(loc.id, /^od-[0-9a-f]{16}$/);
  assert.deepEqual({ ...loc, id: "x" }, { id: "x", name: "Lakeside Family Dental", timezone: "America/Chicago", methods: ["host_confirms"] });
});

test("availability over the weekend the clocks go forward: open periods cut into times, each local time read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=1&from=2027-03-12&to=2027-03-15", { token });
  assert.equal(r.status, 200, r.text);
  const ask = t.od.calls.filter((c) => c.path === "/appointments/Slots").at(-1)!;
  assert.deepEqual(ask.query, { dateStart: "2027-03-12", dateEnd: "2027-03-15", lengthMinutes: "45" }, "no provider chosen: the practice's default");
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-12").map((s: Slot) => s.local_time), ["08:00", "08:45", "09:30", "10:15", "11:00"]);
  assert.deepEqual(day("2027-03-12")[0], { start: "2027-03-12T14:00:00Z", end: "2027-03-12T14:45:00Z", date: "2027-03-12", local_time: "08:00", staff_ids: ["1"], methods: ["host_confirms"] }, "UTC-6");
  assert.deepEqual(day("2027-03-13").map((s: Slot) => s.start), ["2027-03-13T15:00:00Z", "2027-03-13T15:45:00Z"]);
  assert.deepEqual(day("2027-03-14").map((s: Slot) => s.start), ["2027-03-14T14:00:00Z", "2027-03-14T14:45:00Z"], "summer time from 02:00");
  assert.deepEqual(day("2027-03-15").map((s: Slot) => s.local_time), ["08:00", "08:45", "09:30", "10:15", "11:00", "13:00", "13:45", "14:30", "15:15", "16:00"]);
  assert.equal(r.json.slots.length, 19);
});

test("availability today, with a provider, in a customer's time zone; what it refuses", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.deepEqual((await ask("service=1&from=2027-03-11")).json.slots.map((s: Slot) => s.local_time), ["10:00", "10:45", "13:00", "13:45", "14:30", "15:15", "16:00"], "from now on");
  const hyg = await ask("service=2&from=2027-03-15&staff=2");
  assert.equal(t.od.calls.at(-1)!.query.ProvNum, "2");
  assert.deepEqual(hyg.json.slots.map((s: Slot) => [s.local_time, s.staff_ids]).slice(0, 2), [["09:00", ["2"]], ["09:40", ["2"]]]);
  const ny = await ask("service=1&from=2027-03-15&timezone=America/New_York");
  assert.deepEqual(t.od.calls.at(-1)!.query.dateStart, "2027-03-14", "New York's Monday starts on Chicago's Sunday evening");
  assert.deepEqual([ny.json.timezone, ny.json.slots[0].local_time, ny.json.slots[0].date], ["America/New_York", "09:00", "2027-03-15"]);
  assert.ok(ny.json.slots.every((s: Slot) => s.date === "2027-03-15"));
  assert.equal((await ask("service=9&from=2027-03-15")).status, 404);
  assert.equal((await ask("service=3&from=2027-03-15")).status, 404, "hidden");
  assert.equal((await ask("service=1&from=2027-03-15&staff=4")).status, 400, "not one of /v1/staff");
  assert.equal((await ask("service=1&from=2027-03-15&duration=60")).status, 400);
  assert.equal((await ask("service=1&from=2027-03-15&to=2027-03-29")).status, 400, "15 days");
  t.od.fail(429, (c) => c.path === "/appointments/Slots");
  const limited = await ask("service=1&from=2027-03-16");
  assert.deepEqual([limited.status, limited.json.error.code], [503, "upstream_unavailable"]);
});
