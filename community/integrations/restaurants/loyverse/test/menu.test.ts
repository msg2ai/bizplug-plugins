/** Loyverse's items, variants, modifiers and taxes as an order/1 menu for one store, and the quote priced from it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws } from "../../../kit/src/index.ts";
import { makeApp } from "./helpers.ts";

test("location: the store's address and phone from Loyverse, the zone and hours the business typed, pickup by BizPlug's checkout", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/location", { token: await app.connect({ pickup_hours: "mon-fri 08:00-18:00; sat 09:00-13:00" }) });
  assert.deepEqual(r.json, {
    id: "42dc2cec-6f40-11ea-bde9-1269e7c5a22d", name: "Café Aurora Baixa", currency: "EUR", timezone: "Europe/Lisbon",
    address: { line1: "Rua Augusta 10", city: "Lisboa", postal_code: "1100-053", country: "PT" }, phone: "+351210000000",
    hours: [...["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "08:00", close: "18:00" })), { day: "sat", open: "09:00", close: "13:00" }],
    fulfilment: ["pickup"], methods: ["bizplug_checkout"], lead_minutes: 20,
  });
});

test("menu: store prices exactly, included taxes, modifiers of this store, variants; no price where Loyverse gives none exactly", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/menu", { token: await app.connect() });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["EUR", true, true, undefined]);
  assert.deepEqual(m.categories, [{ id: "cat-coffee", name: "Coffee" }, { id: "cat-pastry", name: "Pastry" }]);
  const by = (id: string) => m.items.find((i: { id: string }) => i.id === id);
  assert.deepEqual(by("item-flat"), {
    id: "item-flat", name: "Flat white", description: "Double ristretto, steamed milk.", category_ids: ["cat-coffee"], tax_rate: 13,
    image_urls: ["https://api.loyverse.com/image/flat.jpg"],
    option_groups: [{ id: "mod-milk", name: "Milk", min: 0, max: 2, options: [{ id: "opt-oat", name: "Oat milk", price: 40, default: false }, { id: "opt-soy", name: "Soy milk", price: 40, default: false }] }],
    price: 320, available: true, sku: "SKU-var-flat",
  }, "the 0.255 option and the other store's modifier are left out");
  const bolo = by("item-bolo");
  assert.deepEqual([bolo.price, bolo.variant_required, bolo.available], [250, true, true]);
  assert.deepEqual(bolo.variants, [
    { id: "var-bolo-slice", name: "Slice", price: 250, available: true, sku: "SKU-var-bolo-slice", attributes: [{ name: "Size", value: "Slice" }] },
    { id: "var-bolo-whole", name: "Whole", price: 1800, available: false, sku: "SKU-var-bolo-whole", attributes: [{ name: "Size", value: "Whole" }] },
  ]);
  assert.equal(by("item-water").price, 150, "no entry for the store: the default price");
  assert.equal(by("item-water").tax_rate, 23);
  for (const id of ["item-bread", "item-open", "item-usa", "item-odd"]) assert.equal(by(id).price, null, `${id}: by weight, variable, an added tax, or not whole cents`);
  assert.equal(by("item-gone"), undefined);
  assert.equal(m.items.length, 8);
  // A search and a category narrow it here: Loyverse's API has none.
  assert.deepEqual((await app.bizplug.call("GET", "/v1/menu?q=ristretto", { token: await app.connect() })).json.items.map((i: { id: string }) => i.id), ["item-flat"]);
  assert.equal((await app.bizplug.call("GET", "/v1/menu?category=cat-coffee", { token: await app.connect() })).json.items.length, 3);
});

test("quote: a basket priced from the store, VAT included, signed for at most 15 minutes", async () => {
  const app = makeApp();
  const token = await app.connect();
  const basket = { items: [{ item: "item-flat", options: ["opt-oat"], quantity: 2 }, { item: "item-bolo", variant: "var-bolo-slice", quantity: 1 }, { item: "item-water", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: basket });
  assert.equal(r.json.state, "quoteable", r.text);
  const offer = r.json.offer.offer;
  assert.deepEqual(offer.lines, [
    { item: "item-flat", name: "Flat white", options: [{ id: "opt-oat", name: "Oat milk", price: 40 }], quantity: 2, unit_price: 360, total: 720, tax_rate: 13 },
    { item: "item-bolo", variant: "var-bolo-slice", name: "Bolo de laranja (Slice)", options: [], quantity: 1, unit_price: 250, total: 250, tax_rate: 13 },
    { item: "item-water", name: "Água", options: [], quantity: 1, unit_price: 150, total: 150, tax_rate: 23 },
  ]);
  assert.deepEqual(offer.price, { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 1120, charges: [], discounts: [], taxes: [{ label: "IVA 13%", rate: 13, amount: 112, included: true }, { label: "IVA 23%", rate: 23, amount: 28, included: true }], total: 1120 });
  assert.deepEqual(offer.ordering, { methods: ["bizplug_checkout"], payment: "bizplug_checkout" });
  assert.equal(offer.fulfilment.ready_at, "2027-03-01T13:20:00Z");
  assert.ok(Date.parse(offer.valid_until) - Date.parse(offer.generated_at) <= 15 * 60_000);
  const jwks = (await app.bizplug.call("GET", "/.well-known/jwks.json")).json;
  assert.ok(verifyJws(r.json.offer.signature.jws, jwks).ok);
  assert.deepEqual(payloadOf(r.json.offer.signature.jws), offer);
});

test("quote: each line that cannot be ordered says why; a time before the lead time or outside the hours is refused", async () => {
  const app = makeApp();
  const token = await app.connect({ pickup_hours: "mon-fri 08:00-18:00" });
  const ask = async (items: unknown[], when = "asap", type = "pickup") => (await app.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment: { type, when, ...(type === "delivery" ? { postal_code: "1100-053" } : {}) } } })).json;
  const r = await ask([
    { item: "nope", quantity: 1 },
    { item: "item-bolo", quantity: 1 },
    { item: "item-bolo", variant: "var-bolo-whole", quantity: 1 },
    { item: "item-flat", options: ["opt-shot"], quantity: 1 },
    { item: "item-usa", quantity: 1 },
    { item: "item-nata", variant: "x", quantity: 1 },
  ]);
  assert.equal(r.state, "unavailable");
  assert.deepEqual(r.problems.map((p: { reason: string }) => p.reason), ["unknown_item", "variant_required", "sold_out", "unknown_option", "no_price", "unknown_option"]);
  assert.deepEqual((await ask([{ item: "item-nata", quantity: 1 }], "2027-03-01T13:05:00Z")).problems, [{ reason: "too_soon" }]);
  assert.deepEqual((await ask([{ item: "item-nata", quantity: 1 }], "2027-03-01T21:00:00Z")).problems, [{ reason: "closed" }]);
  assert.deepEqual((await ask([{ item: "item-nata", quantity: 1 }], "asap", "delivery")).problems, [{ reason: "fulfilment_not_offered" }]);
});
