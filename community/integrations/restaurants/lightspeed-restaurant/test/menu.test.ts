/** The K-Series menu as an order/1 menu, and quotes priced from it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { BL, makeApp } from "./helpers.ts";

const PICKUP = { type: "pickup", when: "asap" };

test("menu: screens as categories, items by SKU, prices exact, modifiers and instructions as options, rich data as given", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax], ["EUR", true, true]);
  assert.deepEqual(m.categories, [{ id: "141948669133028", name: "Burgers" }, { id: "141948669133050", name: "Drinks" }]);
  assert.deepEqual(m.items.map((i: { id: string }) => i.id), ["BRG-1", "FRY-1", "PIZ-1", "COLA", "LEMON", "WINE"], "no sub-item, no combo, no item without a SKU");
  const burger = m.items[0];
  assert.deepEqual(burger, {
    id: "BRG-1", name: "Burger", description: "Beef burger, brioche bun.", category_ids: ["141948669133028"], price: 1250, tax_rate: 9,
    image_urls: ["https://rich-content.lsk.example/img/burger_raw.png"], allergens: ["cereals", "mustard"], available: true,
    option_groups: [
      { id: "p0", name: "Extras", min: 0, max: 2, options: [{ id: "p0.MOD-CHS", name: "Cheese", price: 150, default: false }, { id: "p0.MOD-BCN", name: "Bacon", price: 200, default: false }] },
      { id: "i236025632784487", name: "Cooking", min: 0, max: 1, options: [{ id: "i.236025632784494", name: "Medium", price: 0, default: false }, { id: "i.236025632784498", name: "Well done", price: 0, default: false }] },
    ],
  });
  const by = (id: string) => m.items.find((i: { id: string }) => i.id === id);
  assert.deepEqual(by("FRY-1").category_ids, ["141948669133028", "141948669133050"], "a sub-screen's item is its screen's, and shows in both");
  assert.equal(by("PIZ-1").available, false, "a required size with no exact price");
  assert.deepEqual([by("COLA").available, by("COLA").stock], [true, 3]);
  assert.deepEqual([by("LEMON").available, by("LEMON").stock], [false, 0]);
  assert.equal(by("WINE").price, null, "6.333 is not a price in cents");
  const calls = app.system.to("/menu/load/");
  assert.deepEqual(Object.fromEntries(calls.at(-1)!.query), { businessLocationId: String(BL), accountProfile: "takeaway", richContent: "true" });
});

test("location: the restaurant, its zone and currency, the pickup hours it gave, host_confirms", async () => {
  const app = makeApp();
  const token = await app.connect({ pickup_hours: "mon-fri 12:00-22:00", lead_minutes: "30" });
  const r = await app.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: String(BL), name: "Bistro Noord Amsterdam", currency: "EUR", timezone: "Europe/Amsterdam",
    hours: ["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "12:00", close: "22:00" })),
    fulfilment: ["pickup"], methods: ["host_confirms"], lead_minutes: 30,
  });
});

test("quote: a basket priced exactly, signed for 10 minutes, verified against the key set", async () => {
  const app = makeApp();
  const token = await app.connect();
  const basket = { items: [{ item: "BRG-1", options: ["p0.MOD-CHS", "i.236025632784498"], quantity: 2 }, { item: "COLA", quantity: 1 }], fulfilment: PICKUP };
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: basket });
  assert.equal(r.json.state, "quoteable", r.text);
  const offer = r.json.offer.offer;
  assert.deepEqual(offer.lines, [
    { item: "BRG-1", name: "Burger", options: [{ id: "i.236025632784498", name: "Well done", price: 0 }, { id: "p0.MOD-CHS", name: "Cheese", price: 150 }], quantity: 2, unit_price: 1400, total: 2800, tax_rate: 9 },
    { item: "COLA", name: "Cola", options: [], quantity: 1, unit_price: 280, total: 280, tax_rate: 9 },
  ]);
  assert.deepEqual(offer.price, { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 3080, charges: [], discounts: [], taxes: [], total: 3080 });
  assert.deepEqual(offer.ordering, { methods: ["host_confirms"], payment: "at_restaurant" });
  assert.equal(offer.fulfilment.ready_at, "2027-03-01T12:20:00Z");
  assert.equal(Date.parse(offer.valid_until) - Date.parse(offer.generated_at), 10 * 60_000);
  const keys = (await app.bizplug.call("GET", "/.well-known/jwks.json")).json.keys as Jwk[];
  assert.equal(verifyJws(r.json.offer.signature.jws, { keys }).ok, true);
  assert.deepEqual(payloadOf(r.json.offer.signature.jws), offer);
});

test("quote: what cannot be ordered is said per line; tax added at the till or a location not ready gives no price", async () => {
  const app = makeApp();
  const token = await app.connect({ pickup_hours: "mon-sun 12:00-22:00" });
  const q = (items: unknown[], fulfilment: unknown = PICKUP) => app.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } }).then((r) => r.json);
  assert.deepEqual((await q([{ item: "NOPE", quantity: 1 }, { item: "LEMON", quantity: 1 }, { item: "WINE", quantity: 1 }, { item: "PIZ-1", quantity: 1 }, { item: "BRG-1", options: ["p0.MOD-CHS", "p0.MOD-BCN", "p0.NOPE"], quantity: 1 }])).problems.map((p: { reason: string }) => p.reason), ["unknown_item", "sold_out", "no_price", "no_price", "unknown_option"]);
  assert.deepEqual((await q([{ item: "BRG-1", options: ["i.236025632784494", "i.236025632784498"], quantity: 1 }])).problems[0].reason, "too_many_options");
  assert.deepEqual((await q([{ item: "COLA", quantity: 2 }, { item: "COLA", quantity: 2 }])).problems, [{ line: 0, item: "COLA", reason: "insufficient_stock", stock: 3 }, { line: 1, item: "COLA", reason: "insufficient_stock", stock: 3 }]);
  assert.equal((await q([{ item: "COLA", quantity: 1 }], { type: "delivery", when: "asap", postal_code: "1011AB" })).problems[0].reason, "fulfilment_not_offered");
  assert.equal((await q([{ item: "COLA", quantity: 1 }], { type: "pickup", when: "2027-03-01T12:05:00Z" })).problems[0].reason, "too_soon");
  assert.equal((await q([{ item: "COLA", quantity: 1 }], { type: "pickup", when: "2027-03-01T22:30:00Z" })).problems[0].reason, "closed");
  app.system.state.readiness = "NOT_READY";
  assert.equal((await q([{ item: "COLA", quantity: 1 }])).state, "unknown");
  app.system.state.readiness = "READY";
  app.system.state.menu.menuEntryGroups[1].menuEntry[0].taxIncludedInPrice = false;
  app.time.advance(61_000);
  const added = await q([{ item: "COLA", quantity: 1 }]);
  assert.equal(added.state, "unknown");
  assert.match(added.reason, /do not include tax/);
});
