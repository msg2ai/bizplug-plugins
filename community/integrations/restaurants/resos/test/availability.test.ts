/** table/1 availability on resOS: times derived from opening hours, limits counted from bookings, tables' seats. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { periodsOn, specialOn, utc } from "../src/app.ts";
import { makeApp, openingHours } from "./helpers.ts";

type Slot = { slot: string; local_time: string; available: boolean; reason?: string; shift: { id: string; name: string }; methods?: string[] };

test("opening hours: the weekday's regular hours, or the date's special ones; shop hours and deleted rules are not the restaurant's", () => {
  const hours = openingHours().filter((h) => !h.deleted);
  const ids = (date: string) => periodsOn(hours, date).map((p) => p.hour._id);
  assert.deepEqual(ids("2027-03-01"), ["lunch1", "dinner1"], "a Monday");
  assert.deepEqual(ids("2027-03-03"), [], "the closed Wednesday");
  assert.deepEqual(ids("2027-03-06"), ["dinner6", "late6"], "Saturday");
  assert.deepEqual(ids("2027-12-25"), ["xmas"], "a special period replaces the weekday's hours");
  assert.equal(specialOn({ _id: "x", special: true, range: "interval", date: "2027-03-01", endDate: "2027-03-31", day: 5 }, "2027-03-05"), true, "a Friday in the interval");
  assert.equal(specialOn({ _id: "x", special: true, range: "interval", date: "2027-03-01", endDate: "2027-03-31", day: 5 }, "2027-03-04"), false);
  assert.deepEqual([utc("2027-03-02T18:30:00.000Z"), utc("2027-03-02 18:30"), utc("nope")], [Date.parse("2027-03-02T18:30:00Z"), Date.parse("2027-03-02T18:30:00Z"), NaN]);
});

test("availability: a time every seating interval; limits per period and per seating from the bookings that hold a place", async () => {
  const app = makeApp();
  const token = await app.connect();
  const ask = async (q: string) => (await app.bizplug.call("GET", `/v1/availability?${q}`, { token })).json;
  const tue = await ask("date=2027-03-02&party=2");
  assert.equal(tue.timezone, "Europe/Copenhagen");
  assert.deepEqual(tue.areas, [{ id: "terrace", name: "Terrasse" }, { id: "hall", name: "Salen" }], "only areas bookable online");
  const lunch = tue.slots.filter((s: Slot) => s.shift.id === "lunch2");
  assert.deepEqual(lunch.map((s: Slot) => [s.local_time, s.slot]), [["11:30", "2027-03-02T10:30:00Z"], ["12:00", "2027-03-02T11:00:00Z"], ["12:30", "2027-03-02T11:30:00Z"], ["13:00", "2027-03-02T12:00:00Z"], ["13:30", "2027-03-02T12:30:00Z"]]);
  assert.ok(lunch.every((s: Slot) => s.available), "18 of 20 guests (a cancelled booking holds nothing): 2 more fit");
  const dinner = tue.slots.filter((s: Slot) => s.shift.id === "dinner2");
  assert.deepEqual([dinner[0].local_time, dinner.at(-1).local_time, dinner.length], ["17:00", "22:30", 12]);
  assert.deepEqual(dinner[0], { slot: "2027-03-02T16:00:00Z", local_time: "17:00", shift: { id: "dinner2", name: "Aften" }, available: true, methods: ["host_confirms"] });

  const three = await ask("date=2027-03-02&party=3");
  assert.ok(three.slots.filter((s: Slot) => s.shift.id === "lunch2").every((s: Slot) => s.reason === "full"), "the lunch's 20 guests");
  assert.deepEqual(three.slots.filter((s: Slot) => !s.available && s.shift.id === "dinner2").map((s: Slot) => s.local_time), ["19:00"], "10 guests a seating at dinner");
  assert.ok((await ask("date=2027-03-02&party=11")).slots.every((s: Slot) => s.reason === "party_too_large"), "no table or combination online seats 11");
  assert.deepEqual((await ask("date=2027-03-03&party=2")).slots, [], "closed for a private event");
  // Today, 13:00 in Copenhagen: an hour's notice.
  const today = (await ask("date=2027-03-01&party=2")).slots;
  assert.ok(today.filter((s: Slot) => s.shift.id === "lunch1").every((s: Slot) => s.reason === "too_soon"));
  assert.ok(today.filter((s: Slot) => s.shift.id === "dinner1").every((s: Slot) => s.available));
  assert.ok(!today.some((s: Slot) => s.shift.id === "shop1"), "a webshop's hours offer no table");
  // Saturday's late seating runs past midnight, into Sunday's date.
  const late = (await ask("date=2027-03-06&party=2")).slots.filter((s: Slot) => s.shift.id === "late6");
  assert.deepEqual(late.map((s: Slot) => [s.local_time, s.slot]), [["23:00", "2027-03-06T22:00:00Z"], ["00:00", "2027-03-06T23:00:00Z"], ["01:00", "2027-03-07T00:00:00Z"]]);
  assert.equal((await app.bizplug.call("GET", "/v1/availability?date=2027-03-02&party=0", { token })).status, 400);
});

test("availability reads opening hours and tables once in five minutes (resOS allows 60 calls a minute), bookings each time", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (let i = 0; i < 3; i++) await app.bizplug.call("GET", "/v1/availability?date=2027-03-02&party=2", { token });
  assert.equal(app.resos.to("/tables").length, 1);
  assert.equal(app.resos.to("/bookings", "GET").filter((c) => c.query.get("fromDateTime")).length, 3);
  const q = app.resos.to("/bookings", "GET").at(-1)!.query;
  assert.deepEqual([q.get("fromDateTime"), q.get("toDateTime"), q.get("limit")], ["2027-03-02T10:30:00Z", "2027-03-02T22:00:00Z", "100"]);
});
