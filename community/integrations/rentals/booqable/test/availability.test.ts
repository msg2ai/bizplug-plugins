/** Availability for a [start, end) range: Booqable's inventory at a location, half-open ranges, the company's time zone. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instant, wall } from "../src/rental.ts";
import { instance, L, P } from "./helpers.ts";

test("times: UTC in rental/1, the company's wall clock with a Z in Booqable, also across a change of offset", () => {
  assert.equal(wall(Date.parse("2027-03-02T09:00:00Z"), "Europe/Amsterdam"), "2027-03-02T10:00:00Z");
  assert.equal(wall(Date.parse("2027-03-29T09:00:00Z"), "Europe/Amsterdam"), "2027-03-29T11:00:00Z", "summer time");
  assert.equal(wall(Date.parse("2027-03-02T09:00:00Z"), "America/New_York"), "2027-03-02T04:00:00Z");
  assert.equal(instant("2027-03-02T10:00:00.000000+00:00", "Europe/Amsterdam"), Date.parse("2027-03-02T09:00:00Z"));
  assert.equal(instant("2027-07-01T10:00:00+00:00", "Europe/Amsterdam"), Date.parse("2027-07-01T08:00:00Z"));
  assert.ok(Number.isNaN(instant(null, "Europe/Amsterdam")));
});

test("availability: units free for exactly the range at the location, asked of Booqable in the company's local time", async () => {
  const a = instance();
  const token = await a.connect();
  const ask = async (q: string) => (await a.bizplug.call("GET", `/v1/availability?${q}`, { token })).json;
  const all = await ask("start=2027-03-02T08:00:00Z&end=2027-03-02T17:00:00Z");
  assert.equal(all.results.length, 5);
  assert.deepEqual(all.results.find((x: { resource: string }) => x.resource === P.bike), { resource: P.bike, location: L.centraal, timezone: "Europe/Amsterdam", available: true, quantity_available: 4 });
  const sent = a.booqable.calls.find((c) => c.path === "/inventory_availabilities")!;
  assert.deepEqual([sent.query["filter[from]"], sent.query["filter[till]"], sent.query["filter[location_id]"]], ["2027-03-02T09:00:00Z", "2027-03-02T18:00:00Z", L.centraal], "local wall-clock time, as Booqable reads rental times");

  const zuid = await ask(`start=2027-03-02T08:00:00Z&end=2027-03-02T17:00:00Z&location=${L.zuid}&resource=${P.ebike}`);
  assert.deepEqual(zuid.results, [{ resource: P.ebike, location: L.zuid, timezone: "Europe/Amsterdam", available: false, reason: "booked", quantity_available: 0 }]);
  const three = await ask(`start=2027-03-02T08:00:00Z&end=2027-03-02T17:00:00Z&resource=${P.bike}&quantity=5`);
  assert.equal(three.results[0].reason, "booked", "4 bikes, 5 asked");
  const soon = await ask(`start=2027-03-01T12:30:00Z&end=2027-03-01T14:00:00Z&resource=${P.bike}`);
  assert.equal(soon.results[0].reason, "too_soon", "an hour's notice by default");
  assert.equal((await a.bizplug.call("GET", `/v1/availability?start=2027-03-02T08:00:00Z&end=2027-03-02T17:00:00Z&resource=${P.old}`, { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", "/v1/availability?start=2027-03-02T08:00:00Z&end=2027-04-05T08:00:00Z", { token })).status, 400, "more than 31 days");
  assert.equal((await a.bizplug.call("GET", "/v1/availability?start=2027-03-02T08:00:00Z&end=2027-03-02T17:00:00Z&location=nope", { token })).status, 400);
});

test("availability: a range that only touches a booking is free; one minute of overlap is not", async () => {
  const a = instance();
  const token = await a.connect();
  // The room is reserved 10:00-12:00 Amsterdam time (Booqable's wall clock), 09:00-11:00 UTC.
  a.booqable.reserveDirectly(P.room, "2027-03-02T10:00:00Z", "2027-03-02T12:00:00Z");
  const room = async (start: string, end: string) => (await a.bizplug.call("GET", `/v1/availability?start=${start}&end=${end}&resource=${P.room}`, { token })).json.results[0];
  assert.equal((await room("2027-03-02T11:00:00Z", "2027-03-02T12:00:00Z")).available, true, "starts as the booking ends");
  assert.equal((await room("2027-03-02T08:00:00Z", "2027-03-02T09:00:00Z")).available, true, "ends as the booking starts");
  assert.deepEqual(await room("2027-03-02T10:59:00Z", "2027-03-02T12:00:00Z"), { resource: P.room, location: L.centraal, timezone: "Europe/Amsterdam", available: false, reason: "booked", quantity_available: 0 });
  assert.equal((await room("2027-03-02T08:00:00Z", "2027-03-02T09:01:00Z")).available, false);
  assert.equal((await room("2027-03-02T09:30:00Z", "2027-03-02T10:30:00Z")).available, false, "inside it");
  assert.equal((await room("2027-03-02T07:00:00Z", "2027-03-02T13:00:00Z")).available, false, "around it");
  // Had the adapter sent UTC as Booqable's wall clock, 10:00-11:00 UTC would look free (it is 11:00-12:00 local).
  assert.equal((await room("2027-03-02T10:00:00Z", "2027-03-02T11:00:00Z")).available, false);
});
