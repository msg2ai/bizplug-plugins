/** Open times from HubSpot's availability pages: local days asked for, a month at a time, across the night the clocks change. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; methods: string[] };
const HALF_HOURS = Array.from({ length: 16 }, (_, i) => `${String(9 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);

test("availability over the weekend the clocks go forward: each local day exactly, local times read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=3101&from=2027-03-12&to=2027-03-15", { token });
  assert.equal(r.status, 200, r.text);
  const asked = t.hs.calls.filter((c) => c.path.includes("/availability-page/"));
  assert.deepEqual(asked.map((c) => [c.path, c.query]), [["/scheduler/2026-09/meetings/meeting-links/book/availability-page/northwind%2Fdiscovery", { timezone: "America/New_York" }]], "the slug's slash encoded; the current month only");
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["America/New_York", 30, false]);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-12").map((s: Slot) => s.local_time), HALF_HOURS);
  assert.deepEqual(day("2027-03-12")[0], { start: "2027-03-12T14:00:00Z", end: "2027-03-12T14:30:00Z", date: "2027-03-12", local_time: "09:00", methods: ["instant"] }, "UTC-5");
  assert.equal(day("2027-03-15")[0].start, "2027-03-15T13:00:00Z", "UTC-4 after the change");
  assert.equal(r.json.slots.length, 32, "closed at the weekend");
});

test("a range across two months asks HubSpot for both; the longer length; a customer's time zone", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?service=3101&from=2027-03-31&to=2027-04-01&duration=60", { token });
  assert.deepEqual(t.hs.calls.filter((c) => c.path.includes("/availability-page/")).map((c) => c.query.monthOffset), [undefined, "1"]);
  assert.deepEqual([r.json.duration_minutes, r.json.slots[0].end], [60, "2027-03-31T14:00:00Z"]);
  assert.deepEqual([...new Set(r.json.slots.map((s: Slot) => s.date))], ["2027-03-31", "2027-04-01"]);
  const lisbon = await t.bizplug.call("GET", "/v1/availability?service=3101&from=2027-03-15&timezone=Europe/Lisbon", { token });
  assert.equal(lisbon.json.timezone, "Europe/Lisbon");
  assert.equal(lisbon.json.slots[0].local_time, "13:00", "New York 09:00 is 13:00 in Lisbon that week");
});

test("today: only times still to come", async () => {
  const t = instance();
  const token = await t.connect();
  const today = await t.bizplug.call("GET", "/v1/availability?service=3101&from=2027-03-11", { token });
  assert.deepEqual(today.json.slots.map((s: Slot) => s.local_time), HALF_HOURS.slice(2));
});

test("availability refuses what cannot be booked online here, and says which", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=9999&from=2027-03-15")).status, 404);
  assert.equal((await ask("service=3101&from=2027-03-15&duration=45")).status, 400, "not one of its lengths");
  assert.equal((await ask("service=3101&from=2027-03-15&staff=7")).status, 400, "no staff in this adapter");
  assert.equal((await ask("service=3101&from=2027-03-15&to=2027-03-29")).status, 400, "15 days");
  assert.deepEqual((await ask("service=3102&from=2027-03-15")).json.slots.slice(0, 2).map((s: Slot) => [s.local_time, s.methods]), [["09:00", ["host_confirms"]], ["09:45", ["host_confirms"]]]);
  assert.deepEqual((await ask("service=3103&from=2027-03-15")).json.slots[0].methods, ["partner_link"]);
  t.hs.fail(503, (c) => c.path.includes("/availability-page/"));
  assert.equal((await ask("service=3101&from=2027-03-16")).status, 503);
});
