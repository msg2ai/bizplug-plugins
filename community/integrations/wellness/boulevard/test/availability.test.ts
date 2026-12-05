/** Open times from a Boulevard cart: the dates first, then each date's times one after the other, across the night the clocks change, with a person or without. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FACIAL, JO, LASER, MIA, RETIRED, instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; methods: string[]; staff_ids?: string[] };
const q = (s: string) => encodeURIComponent(s);

test("availability over the weekend the clocks go forward: Boulevard's dates, then each date's times, read again as instants", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-13&to=2027-03-15`, { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["America/Los_Angeles", 60, false]);
  const asked = t.blvd.calls.filter((c) => c.op === "cartBookableDates" || c.op === "cartBookableTimes").map((c) => [c.op, c.variables.lower ?? c.variables.date, c.variables.tz]);
  assert.deepEqual(asked, [["cartBookableDates", "2027-03-13", "America/Los_Angeles"], ["cartBookableTimes", "2027-03-13", "America/Los_Angeles"], ["cartBookableTimes", "2027-03-14", "America/Los_Angeles"]], "Monday has no time: never asked");
  const add = t.blvd.calls.find((c) => c.op === "addCartSelectedBookableItem")!;
  assert.deepEqual(Object.keys(add.variables.input).sort(), ["id", "itemId"], "no staff: Boulevard picks who is free");
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-13")[0], { start: "2027-03-13T17:00:00Z", end: "2027-03-13T18:00:00Z", date: "2027-03-13", local_time: "09:00", methods: ["instant"] }, "Saturday, UTC-8");
  assert.equal(day("2027-03-13").length, 33);
  assert.deepEqual([day("2027-03-14")[0].local_time, day("2027-03-14")[0].start], ["10:00", "2027-03-14T17:00:00Z"], "Sunday, UTC-7 from 03:00");
  assert.equal(day("2027-03-14").length, 21);
  assert.equal(r.json.slots.length, 54);
});

test("availability with a person: their variant in the cart, their length, their name on each time; a time they are booked is not open", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${q(LASER)}&from=2027-03-16&staff=${q(JO)}`, { token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.duration_minutes, 60, "Jo's length");
  assert.deepEqual(r.json.slots[0], { start: "2027-03-16T16:00:00Z", end: "2027-03-16T17:00:00Z", date: "2027-03-16", local_time: "09:00", methods: ["instant"], staff_ids: [JO] });
  const add = t.blvd.calls.filter((c) => c.op === "addCartSelectedBookableItem").at(-1)!;
  assert.equal(add.variables.input.itemStaffVariantId, "urn:blvd:ServiceStaffVariant:00000000-0000-4000-8000-000000000205");
  const mia = await t.bizplug.call("GET", `/v1/availability?service=${q(LASER)}&from=2027-03-16&staff=${q(MIA)}`, { token });
  assert.equal(mia.json.duration_minutes, 45);
  assert.equal((await t.bizplug.call("GET", `/v1/availability?service=${q(LASER)}&from=2027-03-16&staff=${q("urn:blvd:Staff:nobody")}`, { token })).status, 400);
});

test("availability without a person for a service whose length differs by person: the longest, the latest it can end", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${q(LASER)}&from=2027-03-16`, { token });
  assert.equal(r.json.duration_minutes, 60);
  assert.equal(r.json.slots[0].end, "2027-03-16T17:00:00Z");
});

test("availability in the customer's time zone: the days are theirs, as Boulevard's tz argument reads them", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-17&timezone=Europe/Brussels`, { token });
  assert.equal(r.json.timezone, "Europe/Brussels");
  assert.ok(r.json.slots.every((s: Slot) => s.date === "2027-03-17"));
  assert.deepEqual([r.json.slots[0].local_time, r.json.slots[0].start], ["00:00", "2027-03-16T23:00:00Z"], "Tuesday 16:00 in Los Angeles is Wednesday midnight in Brussels");
  assert.ok(t.blvd.calls.filter((c) => c.op === "cartBookableTimes").every((c) => c.variables.tz === "Europe/Brussels"));
});

test("availability: an unknown service 404, a disabled one is unknown, a length Boulevard does not offer 400; one cart per service is used again", async () => {
  const t = instance();
  const token = await t.connect();
  assert.equal((await t.bizplug.call("GET", `/v1/availability?service=${q(RETIRED)}&from=2027-03-16`, { token })).status, 404);
  assert.equal((await t.bizplug.call("GET", `/v1/availability?service=nope&from=2027-03-16`, { token })).status, 404);
  assert.equal((await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-16&duration=90`, { token })).status, 400);
  await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-16`, { token });
  await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-17`, { token });
  assert.equal(t.blvd.calls.filter((c) => c.op === "addCartSelectedBookableItem").length, 1);
});

test("Boulevard's rate limit is a 503 with a wait; a token it no longer takes is minted again once", async () => {
  const t = instance();
  const token = await t.connect();
  t.blvd.fail(429, (c) => c.op === "cartBookableDates");
  const r = await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-16`, { token });
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  t.blvd.state.tokens.clear();
  const again = await t.bizplug.call("GET", `/v1/availability?service=${q(FACIAL)}&from=2027-03-16`, { token });
  assert.equal(again.status, 200, again.text);
});
