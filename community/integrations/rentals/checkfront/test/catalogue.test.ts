/** Locations, resources and availability from Checkfront's company and items, rated for the window asked. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeApp } from "./helpers.ts";

test("locations: the company, one place, in its time zone and currency", async () => {
  const app = makeApp();
  const token = await app.connect({ lead_minutes: "120" });
  const l = await app.bizplug.call("GET", "/v1/locations", { token });
  assert.deepEqual(l.json, {
    locations: [{ id: "main", name: "Velo & Co", timezone: "Europe/Amsterdam", currency: "EUR", address: { line1: "Stationsplein 1", city: "Amsterdam", postal_code: "1012 AB", country: "NL" }, phone: "+31 20 123 4567", pickup: true, return: true }],
    methods: ["host_confirms"],
    lead_minutes: 120,
  });
});

test("resources: enabled day and hour items as plain text; nightly and disabled items left out; no invented prices", async () => {
  const app = makeApp();
  const token = await app.connect({ resource_type: "Equipment" });
  const r = await app.bizplug.call("GET", "/v1/resources", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.currency, r.json.minor_unit, r.json.prices_include_tax], ["EUR", true, false]);
  assert.deepEqual(r.json.resources.map((x: { id: string }) => x.id), ["11", "12", "13", "16"]);
  const [bike, cargo, room] = r.json.resources;
  assert.deepEqual(bike, { id: "11", kind: "category", type: "equipment", name: "City bike", description: "Three gears, a basket and a lock.", image_urls: ["https://storage.googleapis.com/cf-public-eu/velo/media/L11-1"], locations: ["main"], quantity: 10, spans: ["days"], min_minutes: 1440, step_minutes: 1440, rates: [], deposit: null, extras: [], available: true });
  assert.equal(cargo.kind, "resource");
  assert.deepEqual([room.spans, room.min_minutes], [["hours"], 60]);
  assert.ok(!r.json.resources.some((x: { name: string }) => x.name === "Houseboat" || x.name === "Old tandem"));
  assert.equal((await app.bizplug.call("GET", "/v1/resources?location=elsewhere", { token })).status, 400);
});

test("availability: Checkfront's rate per item for the window, booked when not enough are free, too soon before the notice", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await app.bizplug.call("POST", "/v1/quote", { token, body: { resource: "12", start: "2027-03-10T09:00:00Z", end: "2027-03-11T09:00:00Z" } });
  await app.bizplug.call("POST", "/v1/book", { token, body: { method: "host_confirms", offer: q.json.offer.signature.jws, resource: "12", start: "2027-03-10T09:00:00Z", end: "2027-03-11T09:00:00Z", customer: { name: "A B", email: "a@example.com" } } });
  const before = app.system.calls.length;
  const r = await app.bizplug.call("GET", "/v1/availability?start=2027-03-10T08:00:00Z&end=2027-03-10T16:00:00Z&quantity=2", { token });
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.json.results.map((x: { resource: string }) => [x.resource, x]));
  assert.deepEqual(by["11"], { resource: "11", location: "main", timezone: "Europe/Amsterdam", available: true, quantity_available: 10 });
  assert.deepEqual([by["12"].available, by["12"].reason, by["12"].quantity_available], [false, "booked", 0]);
  assert.deepEqual([by["13"].available, by["13"].reason], [false, "booked"], "one meeting room, two asked");
  const rated = app.system.calls.slice(before).filter((c) => c.query.get("start_date"));
  assert.deepEqual(rated.map((c) => [c.query.get("item_id"), c.query.get("start_date"), c.query.get("end_date"), c.query.get("start_time"), c.query.get("end_time"), c.query.get("param[qty]")]), [["11,12,16", "20270310", "20270310", null, null, "2"], ["13", "20270310", "20270310", "09:00", "17:00", "2"]]);
  const soon = await app.bizplug.call("GET", "/v1/availability?start=2027-03-01T12:30:00Z&end=2027-03-01T14:00:00Z&resource=11", { token });
  assert.deepEqual([soon.json.results.length, soon.json.results[0].reason], [1, "too_soon"]);
  assert.equal((await app.bizplug.call("GET", "/v1/availability?start=2027-03-10T08:00:00Z&end=2027-03-10T16:00:00Z&resource=99", { token })).status, 404);
});
