/** BigCommerce's products as an order/1 menu, the location, and a basket checked and priced in minor units, never rounded. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { searchWords } from "../src/orders.ts";
import { fakeBigCommerce, instance } from "./helpers.ts";

test("menu: visible physical products with variants, modifiers, stock, photos and named categories", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["GBP", true, true, undefined]);
  assert.deepEqual(m.categories, [{ id: "21", name: "Jackets", image_url: "https://cdn11.bigcommerce.example/jackets.jpg" }, { id: "22", name: "Bags" }], "a hidden category is not named");
  assert.deepEqual(m.items.map((i: { name: string }) => i.name), ["Canvas tote", "Engraved pen", "Linen blazer", "Linen socks", "Odd price", "Wooden buttons"], "by name; hidden and digital products are not on offer");
  const byId = Object.fromEntries(m.items.map((i: { id: string }) => [i.id, i]));
  const blazer = byId["111"];
  assert.deepEqual(blazer, {
    id: "111", name: "Linen blazer", description: "Unlined, washed linen.", category_ids: ["21"], price: 12900, available: true, variant_required: true,
    image_urls: ["https://cdn11.bigcommerce.example/s-a1b2c3d4e5/products/blazer.jpg", "https://cdn11.bigcommerce.example/s-a1b2c3d4e5/products/blazer-back.jpg"],
    variants: [
      { id: "201", name: "Black / M", price: 12900, available: true, stock: 3, sku: "SKU-201", image_url: "https://cdn11.bigcommerce.example/s-a1b2c3d4e5/products/blazer-black.jpg", attributes: [{ name: "Colour", value: "Black" }, { name: "Size", value: "M" }] },
      { id: "202", name: "Black / L", price: 13900, available: false, stock: 0, sku: "SKU-202", attributes: [{ name: "Colour", value: "Black" }, { name: "Size", value: "L" }] },
      { id: "203", name: "Navy / M", price: 12900, available: true, stock: 5, sku: "SKU-203", attributes: [{ name: "Colour", value: "Navy" }, { name: "Size", value: "M" }] },
    ],
    option_groups: [{ id: "31", name: "Monogram", min: 0, max: 1, options: [{ id: "31.41", name: "None", price: 0, default: true }, { id: "31.42", name: "Initials", price: 1200, default: false }] }],
  });
  assert.deepEqual(byId["112"].option_groups, [{ id: "32", name: "Strap", min: 1, max: 1, options: [{ id: "32.43", name: "Cotton", price: 0, default: true }, { id: "32.44", name: "Leather", price: 490, default: false }] }], "20 % of 24.50 is exact; a value whose purchasing is disabled is not offered");
  assert.deepEqual([byId["112"].stock, byId["116"].stock, byId["116"].price], [undefined, 5, 900], "stock only where BigCommerce counts it");
  assert.equal(byId["113"].price, null, "10.005 GBP is not an amount in pence: no price, never a rounded one");
  assert.equal(byId["115"].available, false, "a required text modifier cannot be filled in here");
  assert.equal((blazer as { allergens?: unknown }).allergens, undefined, "none claimed");
  assert.ok(a.bc.calls.filter((c) => c.path === "/v3/catalog/products").every((c) => c.query.get("limit") === "10" && /modifiers/.test(c.query.get("include") ?? "")));
});

test("menu: a search and a category ask BigCommerce itself; a large catalog says it is truncated", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("GET", "/v1/menu?q=linen%20blazer", { token });
  assert.deepEqual(q.json.items.map((i: { id: string }) => i.id), ["111"]);
  assert.equal(a.bc.calls.at(-2)!.query.get("keyword"), "linen blazer");
  const c = await a.bizplug.call("GET", "/v1/menu?category=22", { token });
  assert.deepEqual(c.json.items.map((i: { id: string }) => i.id), ["112"]);
  assert.equal(a.bc.calls.at(-2)!.query.get("categories:in"), "22");
  assert.equal((await a.bizplug.call("GET", "/v1/menu?category=x:1", { token })).status, 400);
  assert.equal(searchWords('name:"x" & (y)'), "name x y");

  const big = fakeBigCommerce({ now: a.time.now });
  const base = big.state.products[5];
  big.state.products = Array.from({ length: 130 }, (_, i) => ({ ...base, id: 5000 + i, name: `Sock ${String(i).padStart(3, "0")}` }));
  const b = instance({ bc: big, time: a.time });
  const t = await b.connect();
  const m = (await b.bizplug.call("GET", "/v1/menu", { token: t })).json;
  assert.deepEqual([m.items.length, m.truncated], [100, true]);
  assert.equal(big.calls.filter((x) => x.path === "/v3/catalog/products").length, 10, "ten pages of 10, side by side");
});

test("location: the pickup location's address and operating hours, the store's currency and time zone", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/location", { token });
  assert.deepEqual(r.json, {
    id: "a1b2c3d4e5:1", name: "Linen & Co", currency: "GBP", timezone: "Europe/London", address: { line1: "12 Brick Lane", city: "London", postal_code: "E1 6RF", country: "GB" }, phone: "+44 20 7946 0001", website: "https://linen.example",
    hours: ["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "09:00", close: "18:00" })).concat([{ day: "sat", open: "10:00", close: "16:00" }]),
    fulfilment: ["pickup"], methods: ["host_confirms"], lead_minutes: 30,
  });
});

test("quote: a basket priced from the products, modifiers included, signed; prices with tax are what the customer pays", async () => {
  const a = instance();
  const token = await a.connect();
  const basket = { items: [{ item: "111", variant: "201", options: ["31.42"], quantity: 2 }, { item: "112", options: ["32.44"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
  const q = await a.bizplug.call("POST", "/v1/quote", { token, body: basket });
  assert.equal(q.json.state, "quoteable", q.text);
  const o = q.json.offer.offer;
  assert.deepEqual(payloadOf(q.json.offer.signature.jws), o);
  assert.deepEqual(o.lines, [
    { item: "111", variant: "201", name: "Linen blazer (Black / M)", options: [{ id: "31.42", name: "Initials", price: 1200 }], quantity: 2, unit_price: 14100, total: 28200 },
    { item: "112", name: "Canvas tote", options: [{ id: "32.44", name: "Leather", price: 490 }], quantity: 1, unit_price: 2940, total: 2940 },
  ]);
  assert.deepEqual(o.price, { currency: "GBP", minor_unit: true, exact: true, tax_included: true, subtotal: 31140, charges: [], discounts: [], taxes: [], total: 31140 });
  assert.deepEqual([o.fulfilment.ready_at, o.ordering], ["2027-03-01T10:30:00Z", { methods: ["host_confirms"], payment: "at_restaurant" }]);
  assert.ok(Date.parse(o.valid_until) - Date.parse(o.generated_at) <= 15 * 60_000);
});

test("quote: what cannot be ordered is said per line; a store whose prices exclude tax answers unknown", async () => {
  const a = instance();
  const token = await a.connect();
  const ask = async (items: unknown[], fulfilment: Record<string, unknown> = { type: "pickup", when: "asap" }) => (await a.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } })).json;
  const r = await ask([
    { item: "999", quantity: 1 },
    { item: "111", quantity: 1 },
    { item: "111", variant: "202", quantity: 1 },
    { item: "111", variant: "201", quantity: 4 },
    { item: "112", quantity: 1 },
    { item: "112", options: ["32.43", "31.42"], quantity: 1 },
    { item: "113", quantity: 1 },
    { item: "115", quantity: 1 },
    { item: "117", quantity: 1 },
    { item: "116", quantity: 3 },
    { item: "116", quantity: 3 },
  ]);
  assert.equal(r.state, "unavailable");
  assert.deepEqual(r.problems, [
    { line: 0, item: "999", reason: "unknown_item" },
    { line: 1, item: "111", reason: "variant_required" },
    { line: 2, item: "111", reason: "sold_out" },
    { line: 3, item: "111", reason: "insufficient_stock", stock: 3 },
    { line: 4, item: "112", reason: "options_required" },
    { line: 5, item: "112", reason: "unknown_option" },
    { line: 6, item: "113", reason: "no_price" },
    { line: 7, item: "115", reason: "no_price" },
    { line: 8, item: "117", reason: "no_price" },
    { line: 9, item: "116", reason: "insufficient_stock", stock: 5 },
    { line: 10, item: "116", reason: "insufficient_stock", stock: 5 },
  ]);
  assert.deepEqual((await ask([{ item: "116", quantity: 1 }], { type: "delivery", when: "asap", postal_code: "E1 6AN" })).problems, [{ reason: "fulfilment_not_offered" }]);
  assert.deepEqual((await ask([{ item: "116", quantity: 1 }], { type: "pickup", when: "2027-03-01T10:10:00Z" })).problems, [{ reason: "too_soon" }]);
  assert.deepEqual((await ask([{ item: "116", quantity: 1 }], { type: "pickup", when: "2027-03-07T12:00:00Z" })).problems, [{ reason: "closed" }], "Sunday");
  a.bc.state.store.is_price_entered_with_tax = false;
  const u = await ask([{ item: "116", quantity: 1 }]);
  assert.equal(u.state, "unknown");
  assert.match(u.reason, /entered without tax/);
});

test("money: each currency in its own minor unit, exactly", async () => {
  for (const [currency, price, minor] of [["JPY", 15000, 15000], ["KWD", 12.345, 12345], ["KWD", 12.3456, null], ["EUR", 129, 12900], ["BHD", 1.5, 1500]] as const) {
    const s = fakeBigCommerce();
    s.state.store.currency = currency;
    s.state.products[5].calculated_price = price;
    s.state.products[5].variants[0].calculated_price = price;
    const a = instance({ bc: s });
    const token = await a.connect();
    const socks = (await a.bizplug.call("GET", "/v1/menu", { token })).json.items.find((i: { id: string }) => i.id === "116");
    assert.equal(socks.price, minor, `${currency} ${price}`);
  }
});
