/** Clover's inventory as an order/1 menu, the location, and a basket priced and checked against Clover's own totals. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { makeApp } from "./helpers.ts";

const BASKET = {
  items: [{ item: "ITBAGEL000001", options: ["MODBACON00001", "MODAVOCADO002"], quantity: 2 }, { item: "ITCOFFEE00002", options: ["MODLARGE00005"], quantity: 1 }, { item: "ITWATER000003", quantity: 1 }],
  fulfilment: { type: "pickup", when: "asap" },
};

test("location: the merchant, its address and zone, the pickup hours it typed, and how it takes orders", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/location", { token: await app.connect({ pickup_hours: "mon-fri 07:00-15:00; sat 08:00-14:00" }) });
  assert.deepEqual(r.json, {
    id: "HSC7Q4J2W8K1N", name: "Hudson Street Café", currency: "USD", timezone: "America/New_York",
    address: { line1: "120 Hudson St", city: "New York", postal_code: "10013", country: "US" },
    hours: [...["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "07:00", close: "15:00" })), { day: "sat", open: "08:00", close: "14:00" }],
    fulfilment: ["pickup"], methods: ["host_confirms"], lead_minutes: 20,
  });
});

test("menu: items not hidden, fixed prices in cents, modifier groups as options; variable and per-unit prices have none", async () => {
  const app = makeApp();
  const m = (await app.bizplug.call("GET", "/v1/menu", { token: await app.connect() })).json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax], ["USD", true, false]);
  assert.deepEqual(m.categories, [{ id: "CATBREAKFAST1", name: "Breakfast" }, { id: "CATDRINKS0002", name: "Drinks" }]);
  const by = Object.fromEntries(m.items.map((i: { id: string }) => [i.id, i]));
  assert.equal(by.ITSTAFF000006, undefined, "hidden on the Register");
  assert.deepEqual(by.ITBAGEL000001, {
    id: "ITBAGEL000001", name: "Bagel with cream cheese", category_ids: ["CATBREAKFAST1"], price: 450, tax_rate: 8.875, image_urls: [], available: true, sku: "BAG-1",
    option_groups: [{ id: "MGEXTRAS00001", name: "Extras", min: 0, max: 2, options: [{ id: "MODBACON00001", name: "Bacon", price: 200, default: false }, { id: "MODAVOCADO002", name: "Avocado", price: 150, default: false }] }],
  });
  assert.deepEqual(by.ITCOFFEE00002.option_groups[0], { id: "MGSIZE0000002", name: "Size", min: 1, max: 1, options: [{ id: "MODSMALL00004", name: "Small", price: 0, default: false }, { id: "MODLARGE00005", name: "Large", price: 75, default: false }] });
  assert.equal(by.ITWATER000003.tax_rate, undefined, "no tax rate");
  assert.deepEqual([by.ITSALAD000004.price, by.ITSPECIAL0005.price], [null, null]);
  assert.equal(by.ITMUFFIN00007.available, false);
  assert.equal(by.ITWINGS000008.available, false, "a required choice with nothing available");
  assert.equal(m.items.length, 7);
  assert.ok(app.clover.calls.some((c) => c.path === "/items" && c.query.get("expand") === "categories,modifierGroups,taxRates"));
});

test("quote: priced here, checked against Clover's checkout, its sales tax added and signed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(r.json.state, "quoteable", r.text);
  const offer = r.json.offer.offer;
  assert.deepEqual(offer.price, { currency: "USD", minor_unit: true, exact: true, tax_included: false, subtotal: 2150, charges: [], discounts: [], taxes: [{ label: "NYC Sales Tax", amount: 173, included: false }], total: 2323 });
  assert.deepEqual(offer.lines[0], { item: "ITBAGEL000001", name: "Bagel with cream cheese", options: [{ id: "MODAVOCADO002", name: "Avocado", price: 150 }, { id: "MODBACON00001", name: "Bacon", price: 200 }], quantity: 2, unit_price: 800, total: 1600, tax_rate: 8.875 });
  assert.deepEqual(offer.ordering, { methods: ["host_confirms"], payment: "at_restaurant" });
  assert.equal(offer.fulfilment.ready_at, "2027-03-01T13:20:00Z");
  const jwks = (await app.bizplug.call("GET", "/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(r.json.offer.signature.jws, jwks).ok);
  assert.deepEqual(payloadOf(r.json.offer.signature.jws), offer);
  const checkout = app.clover.to("/atomic_order/checkouts", "POST").at(-1)!;
  assert.equal(checkout.body.orderCart.lineItems.length, 4, "one line item per unit");
  assert.deepEqual(checkout.body.orderCart.orderType, { id: "OTTAKEOUT0002" });
  assert.equal(app.clover.state.orders.size, 0, "a quote makes nothing in Clover");
});

test("quote: a VAT merchant's prices include the VAT, shown for information", async () => {
  const app = makeApp({ vat: true });
  const r = await app.bizplug.call("POST", "/v1/quote", { token: await app.connect(), body: BASKET });
  assert.deepEqual(r.json.offer.offer.price, { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 2150, charges: [], discounts: [], taxes: [{ label: "VAT 23%", amount: 365, included: true }], total: 2150 });
});

test("quote: problems per line, closed hours, too soon, delivery; and unknown when Clover's total differs", async () => {
  const app = makeApp();
  const token = await app.connect({ pickup_hours: "mon-fri 07:00-15:00" });
  const ask = async (items: unknown[], fulfilment: unknown = { type: "pickup", when: "asap" }) => (await app.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } })).json;
  const r = await ask([{ item: "NOPE", quantity: 1 }, { item: "ITMUFFIN00007", quantity: 1 }, { item: "ITSALAD000004", quantity: 1 }, { item: "ITCOFFEE00002", quantity: 1 }, { item: "ITBAGEL000001", options: ["MODLOX0000003"], quantity: 1 }, { item: "ITWINGS000008", quantity: 1 }, { item: "ITCOFFEE00002", options: ["MODSMALL00004", "MODLARGE00005"], quantity: 1 }]);
  assert.equal(r.state, "unavailable");
  assert.deepEqual(r.problems.map((p: { reason: string }) => p.reason), ["unknown_item", "sold_out", "no_price", "options_required", "unknown_option", "no_price", "too_many_options"]);
  assert.deepEqual((await ask([{ item: "ITWATER000003", quantity: 1 }], { type: "pickup", when: "2027-03-01T23:30:00Z" })).problems, [{ reason: "closed" }]);
  assert.deepEqual((await ask([{ item: "ITWATER000003", quantity: 1 }], { type: "pickup", when: "2027-03-01T13:05:00Z" })).problems, [{ reason: "too_soon" }]);
  assert.deepEqual((await ask([{ item: "ITWATER000003", quantity: 1 }], { type: "delivery", when: "asap", postal_code: "10013" })).problems, [{ reason: "fulfilment_not_offered" }]);
  // Clover would price the water otherwise than the menu read a minute ago (a change, a discount): no offer.
  app.clover.state.items[2].price = 225;
  const u = await ask([{ item: "ITWATER000003", quantity: 1 }]);
  assert.equal(u.state, "unknown");
  assert.match(u.reason, /Clover prices this basket differently/);
});
