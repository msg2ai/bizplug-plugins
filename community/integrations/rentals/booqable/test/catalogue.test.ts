/** Locations and resources from Booqable: minor units, the company's currency, tax and time zone, what is left out. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance, L, P } from "./helpers.ts";

test("locations: rental locations with pickup, the company's time zone and currency", async () => {
  const a = instance();
  const token = await a.connect();
  const r = (await a.bizplug.call("GET", "/v1/locations", { token })).json;
  assert.deepEqual(r.locations.map((l: { id: string }) => l.id), [L.centraal, L.zuid], "the internal warehouse is not a rental location");
  assert.deepEqual(r.locations[0], { id: L.centraal, name: "Amsterdam Centraal", timezone: "Europe/Amsterdam", currency: "EUR", address: { line1: "Stationsplein 1", city: "Amsterdam", postal_code: "1012 AB", country: "NL" }, pickup: true, return: true });
  assert.equal(r.locations[1].address.country, undefined, "a country written out is not a code: left out");
  assert.deepEqual([r.methods, r.lead_minutes], [["host_confirms"], 60]);
});

test("resources: rental products shown in the store, rates in cents, deposit, extras, type from a tag", async () => {
  const a = instance();
  const token = await a.connect({ resource_type: "equipment" });
  const r = (await a.bizplug.call("GET", "/v1/resources", { token })).json;
  assert.deepEqual([r.currency, r.minor_unit, r.prices_include_tax], ["EUR", true, true]);
  const byId = Object.fromEntries(r.resources.map((x: { id: string }) => [x.id, x]));
  assert.deepEqual(Object.keys(byId).sort(), [P.bike, P.ebike, P.room, P.desk, P.van].sort(), "archived, hidden and non-rental products are not resources");
  const bike = byId[P.bike];
  assert.deepEqual({ ...bike, extras: bike.extras.length }, {
    id: P.bike, kind: "category", type: "equipment", name: "City bike", description: "Dutch city bike with 3 gears .", image_urls: ["https://cdn.booqable.example/bike.jpg"],
    spans: ["hours", "days"], rates: [{ unit: "day", price: 1500 }], deposit: { amount: 5000, refundable: true }, extras: 3, available: true,
  });
  assert.deepEqual(bike.extras, [{ id: P.helmet, name: "Helmet", price: 250, per: "day", max_quantity: 50 }, { id: P.lock, name: "Extra lock", price: 900, per: "rental", max_quantity: 50 }, { id: P.catering, name: "Catering", price: null, per: "rental", max_quantity: 50 }]);
  assert.equal(byId[P.ebike].image_urls, undefined, "an http photo is not passed on");
  assert.deepEqual([byId[P.room].type, byId[P.room].rates, byId[P.room].description], ["meeting_room", [{ unit: "hour", price: 2500 }], "Eight seats, screen, canal view."]);
  assert.deepEqual([byId[P.desk].type, byId[P.desk].rates], ["desk", []], "a fixed price is no rate: the quote prices it");
  assert.deepEqual([byId[P.van].type, byId[P.van].rates, byId[P.van].deposit], ["vehicle", [], { amount: 30000, refundable: true }], "a price structure is no single rate");

  // A company that prices before tax, rents by the day only, in a currency that cannot be passed on safely.
  a.booqable.state.settings.pricing.tax_strategy = "exclusive";
  a.booqable.state.settings.orders.use_times = false;
  a.booqable.state.company.currency = "HUF";
  a.time.advance(3 * 60_000);
  const after = (await a.bizplug.call("GET", "/v1/resources", { token })).json;
  assert.deepEqual([after.prices_include_tax, after.resources[0].spans, after.resources[0].rates, after.resources[0].deposit], [false, ["days"], [], null]);
  assert.equal((await a.bizplug.call("GET", "/v1/resources?location=nope", { token })).status, 400);
});
