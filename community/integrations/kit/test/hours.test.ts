/** Pickup hours a business types, and local time in its zone (hours.ts), across a change to summer time. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { hhmm, isOpen, local, parseHours, toUtc, validZone, weekday } from "../src/index.ts";

test("hours: local time in the business's zone, across the change to summer time", () => {
  assert.equal(toUtc("2027-03-27", 19 * 60, "Europe/Rome"), Date.parse("2027-03-27T18:00:00Z"));
  assert.equal(toUtc("2027-03-28", 19 * 60, "Europe/Rome"), Date.parse("2027-03-28T17:00:00Z"));
  assert.equal(toUtc("2027-03-14", 10 * 60, "America/New_York"), Date.parse("2027-03-14T14:00:00Z"));
  assert.deepEqual(local(Date.parse("2027-03-28T17:00:00Z"), "Europe/Rome"), { date: "2027-03-28", minutes: 19 * 60, seconds: 0, day: "sun" });
  assert.equal(weekday("2027-03-01"), "mon");
  assert.equal(hhmm(19 * 60 + 5), "19:05");
  assert.equal(validZone("America/New_York"), true);
  assert.equal(validZone("Mars/Olympus"), false);
});

test("hours: as a business writes them, or null", () => {
  const h = parseHours("mon-fri 09:00-18:00; sat 10:00-14:00 15:00-17:00; sun 18:00-24:00")!;
  assert.deepEqual(h.mon, [[540, 1080]]);
  assert.deepEqual(h.sat, [[600, 840], [900, 1020]]);
  assert.deepEqual(h.sun, [[1080, 1440]]);
  assert.equal(isOpen(h, Date.parse("2027-03-01T14:00:00Z"), "America/New_York"), true, "10:00 on a Monday in New York");
  assert.equal(isOpen(h, Date.parse("2027-03-06T19:30:00Z"), "America/New_York"), false, "14:30 on a Saturday: between the periods");
  for (const bad of ["", "weekdays", "mon 9-18", "fri-mon 09:00-18:00", "mon 18:00-09:00", "mon"]) assert.equal(parseHours(bad), null, bad);
});
