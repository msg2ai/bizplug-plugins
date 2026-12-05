/** WooCommerce's products as an order/1 menu, its tax worked out exactly, and a basket priced in minor units, never rounded. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { basketTaxes, postcodeMatches, rateE4, ratesFor, type WooRate } from "../src/tax.ts";
import { fakeWoo, instance } from "./helpers.ts";

test("menu: published products with their variations, sizes and colours, stock, photos, categories and VAT rate", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["GBP", true, true, undefined]);
  assert.deepEqual(m.categories, [{ id: "15", name: "Bouquets", image_url: "https://shop.example/wp-content/uploads/bouquets.jpg" }, { id: "16", name: "Plants" }]);
  assert.deepEqual(m.items.map((i: { name: string }) => i.name), ["Gift card", "Monstera in pot", "Peony bouquet", "Plant food", "Vase by weight"], "hidden, external and draft products left out");
  const [gift, monstera, peony, food, vase] = m.items;
  assert.deepEqual(peony, {
    id: "101", name: "Peony bouquet", description: "Seasonal peonies, hand-tied.", category_ids: ["15"], tax_rate: 20, image_urls: ["https://shop.example/wp-content/uploads/peony.jpg"], option_groups: [],
    price: 3500, available: true, sku: "PEONY", variant_required: true,
    variants: [
      { id: "1011", name: "Small / Pink", price: 3500, available: true, stock: 6, sku: "PEONY-S", image_url: "https://shop.example/wp-content/uploads/peony-s.jpg", attributes: [{ name: "Size", value: "Small" }, { name: "Colour", value: "Pink" }] },
      { id: "1012", name: "Large / Pink", price: 5550, available: true, sku: "PEONY-L", attributes: [{ name: "Size", value: "Large" }, { name: "Colour", value: "Pink" }] },
    ],
  }, "a variation with an 'any' attribute is left out");
  assert.deepEqual([monstera.price, monstera.stock, monstera.tax_rate, monstera.description], [2499, 4, 20, "A big one & easy."]);
  assert.deepEqual([gift.price, gift.tax_rate, gift.stock], [2500, undefined, undefined], "not taxed, stock not managed");
  assert.deepEqual([food.price, food.available, food.stock, food.tax_rate], [450, false, 0, 5], "out of stock; reduced rate");
  assert.deepEqual([vase.price, vase.available], [null, false]);
});

test("menu: a search and a category ask WooCommerce itself; a large catalog says it is truncated", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("GET", "/v1/menu?q=peony", { token });
  assert.deepEqual(q.json.items.map((i: { id: string }) => i.id), ["101"]);
  assert.equal(a.woo.calls.filter((c) => c.path === "/products").at(-1)!.query.search, "peony");
  const c = await a.bizplug.call("GET", "/v1/menu?category=16", { token });
  assert.deepEqual(c.json.items.map((i: { id: string }) => i.id), ["102", "104"]);
  a.woo.state.products.push(...Array.from({ length: 120 }, (_, i) => ({ ...a.woo.state.products[1], id: 2000 + i, name: `Fern ${i}` })));
  const b = instance({ woo: a.woo, time: a.time });
  const m = (await b.bizplug.call("GET", "/v1/menu", { token: await b.connect() })).json;
  assert.deepEqual([m.items.length, m.truncated], [100, true]);
});

test("money: each currency in its own minor unit, exactly", async () => {
  for (const [currency, price, minor] of [["JPY", "1500", 1500], ["KWD", "3.125", 3125], ["USD", "24.999", null], ["EUR", "24.9", 2490]] as const) {
    const w = fakeWoo();
    w.state.general.find((s) => s.id === "woocommerce_currency")!.value = currency;
    w.state.products[1].price = price;
    const a = instance({ woo: w });
    const token = await a.connect();
    assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).json.items.find((i: { id: string }) => i.id === "102").price, minor, `${price} ${currency}`);
  }
});

test("tax: rates read exactly, matched to the store's address as WooCommerce matches them", () => {
  assert.deepEqual([rateE4("20.0000"), rateE4("8.875"), rateE4("0"), rateE4("abc"), rateE4("8.12345")], [200000, 88750, 0, null, null]);
  assert.equal(postcodeMatches("10*", "10013"), true);
  assert.equal(postcodeMatches("90210...90299", "90213"), true);
  assert.equal(postcodeMatches("90210...90299", "90300"), false);
  assert.equal(postcodeMatches("E2 7RG", "e27rg"), true);
  const base = { country: "US", state: "NY", postcode: "10013", city: "New York" };
  const rates: WooRate[] = [
    { id: 1, country: "US", state: "NY", rate: "4.0000", name: "NY State", priority: 1, order: 0, class: "standard" },
    { id: 2, country: "US", state: "NY", rate: "8.8750", name: "Shadowed", priority: 1, order: 1, class: "standard" },
    { id: 3, country: "US", state: "NY", postcodes: ["10*"], rate: "4.5000", name: "NYC", priority: 2, order: 0, class: "standard" },
    { id: 4, country: "US", state: "CA", rate: "7.2500", name: "CA", priority: 1, order: 0, class: "standard" },
    { id: 5, country: "US", state: "NY", cities: ["Buffalo"], rate: "4.7500", name: "Erie", priority: 3, order: 0, class: "standard" },
  ];
  assert.deepEqual(ratesFor(rates, base, "")!.map((r) => r.name), ["NY State", "NYC"], "one rate a priority; other states, postcodes and cities do not match");
  assert.equal(ratesFor([...rates, { id: 6, country: "US", rate: "1.0000", name: "On tax", priority: 4, compound: true, class: "standard" }], base, ""), null, "compound rates are not worked out");
  const ny = ratesFor(rates, base, "")!;
  // Added, rounded per line: 4 % of 24.99 is 0.9996 (1.00), 4.5 % is 1.12455 (1.12).
  assert.deepEqual(basketTaxes([{ total: 7000, rates: ny }, { total: 2499, rates: ny }], false, false).map((t) => [t.label, t.amount]), [["NY State 4%", 380], ["NYC 4.5%", 427]]);
  // Rounded at subtotal: three lines of 0.99 at 20 % are 0.198 each, 0.20 rounded per line, 0.59 together.
  const vat = [{ id: 9, name: "VAT", rate: 20, e4: 200000 }];
  const three = [{ total: 99, rates: vat }, { total: 99, rates: vat }, { total: 99, rates: vat }];
  assert.deepEqual([basketTaxes(three, false, false)[0].amount, basketTaxes(three, false, true)[0].amount], [60, 59]);
  // Included, two rates: each its share of the price, 100 / (100 + 4 + 4.5).
  assert.deepEqual(basketTaxes([{ total: 10850, rates: ny }], true, false).map((t) => t.amount), [400, 450]);
});

const BASKET = { items: [{ item: "101", variant: "1011", quantity: 2 }, { item: "102", quantity: 1 }, { item: "103", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

test("quote, prices with VAT (UK): the total is the prices, the VAT in them shown per rate for information, signed", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(r.json.state, "quoteable", r.text);
  const offer = r.json.offer.offer;
  assert.deepEqual(payloadOf(r.json.offer.signature.jws), offer);
  assert.deepEqual(offer.lines, [
    { item: "101", variant: "1011", name: "Peony bouquet (Small / Pink)", options: [], quantity: 2, unit_price: 3500, total: 7000, tax_rate: 20 },
    { item: "102", name: "Monstera in pot", options: [], quantity: 1, unit_price: 2499, total: 2499, tax_rate: 20 },
    { item: "103", name: "Gift card", options: [], quantity: 1, unit_price: 2500, total: 2500 },
  ]);
  // 20/120 of 70.00 is 11.6667 (11.67), of 24.99 is 4.165 (4.17); the gift card is not taxed.
  assert.deepEqual(offer.price, { currency: "GBP", minor_unit: true, exact: true, tax_included: true, subtotal: 11999, charges: [], discounts: [], taxes: [{ label: "VAT 20%", rate: 20, amount: 1584, included: true }], total: 11999 });
  assert.deepEqual(offer.fulfilment, { type: "pickup", when: "asap", ready_at: "2027-03-01T12:30:00Z" });
});

test("quote, prices before tax (New York): the store's sales taxes are added, per line, and are part of the total", async () => {
  const w = fakeWoo();
  const set = (id: string, v: string) => ((w.state.general.find((s) => s.id === id) ?? w.state.tax.find((s) => s.id === id))!.value = v);
  set("woocommerce_default_country", "US:NY");
  set("woocommerce_currency", "USD");
  set("woocommerce_store_postcode", "10013");
  set("woocommerce_store_city", "New York");
  set("woocommerce_prices_include_tax", "no");
  w.state.taxes = [
    { id: 10, country: "US", state: "NY", postcodes: [], cities: [], rate: "4.0000", name: "NY State", priority: 1, compound: false, order: 0, class: "standard" },
    { id: 11, country: "US", state: "NY", postcodes: ["10*"], cities: [], rate: "4.5000", name: "NYC", priority: 2, compound: false, order: 0, class: "standard" },
  ];
  w.state.site.timezone_string = "America/New_York";
  const a = instance({ woo: w });
  const token = await a.connect({ pickup_hours: "" });
  const offer = (await a.bizplug.call("POST", "/v1/quote", { token, body: BASKET })).json.offer.offer;
  assert.deepEqual(offer.price, {
    currency: "USD", minor_unit: true, exact: true, tax_included: false, subtotal: 11999, charges: [], discounts: [],
    taxes: [{ label: "NY State 4%", rate: 4, amount: 380, included: false }, { label: "NYC 4.5%", rate: 4.5, amount: 427, included: false }],
    total: 12806,
  });
  assert.equal(offer.lines[0].tax_rate, undefined, "two rates: none named alone");
  // A compound rate is not worked out here: no price rather than a wrong one.
  w.state.taxes.push({ id: 12, country: "US", state: "NY", postcodes: [], cities: [], rate: "1.0000", name: "On tax", priority: 3, compound: true, order: 0, class: "standard" });
  a.time.advance(61_000);
  const r = await a.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.deepEqual(r.json.problems.map((p: { reason: string }) => p.reason), ["no_price", "no_price"]);
});

test("quote: what cannot be ordered as asked says why, line by line, and signs nothing", async () => {
  const a = instance();
  const token = await a.connect();
  const quote = (items: unknown[], fulfilment: unknown = { type: "pickup", when: "asap" }) => a.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } });
  const cases: [unknown[], unknown[]][] = [
    [[{ item: "999", quantity: 1 }], [{ line: 0, item: "999", reason: "unknown_item" }]],
    [[{ item: "105", quantity: 1 }], [{ line: 0, item: "105", reason: "unknown_item" }]],
    [[{ item: "106", quantity: 1 }], [{ line: 0, item: "106", reason: "unknown_item" }]],
    [[{ item: "101", quantity: 1 }], [{ line: 0, item: "101", reason: "variant_required" }]],
    [[{ item: "101", variant: "1013", quantity: 1 }], [{ line: 0, item: "101", reason: "unknown_option" }]],
    [[{ item: "101", variant: "9999", quantity: 1 }], [{ line: 0, item: "101", reason: "unknown_option" }]],
    [[{ item: "102", variant: "1011", quantity: 1 }], [{ line: 0, item: "102", reason: "unknown_option" }]],
    [[{ item: "104", quantity: 1 }], [{ line: 0, item: "104", reason: "sold_out" }]],
    [[{ item: "107", quantity: 1 }], [{ line: 0, item: "107", reason: "sold_out" }]],
    [[{ item: "102", quantity: 5 }], [{ line: 0, item: "102", reason: "insufficient_stock", stock: 4 }]],
    [[{ item: "101", variant: "1011", quantity: 4 }, { item: "101", variant: "1011", quantity: 3 }], [{ line: 0, item: "101", reason: "insufficient_stock", stock: 6 }, { line: 1, item: "101", reason: "insufficient_stock", stock: 6 }]],
  ];
  for (const [items, problems] of cases) {
    const r = await quote(items);
    assert.deepEqual([r.json.state, r.json.problems, r.json.offer], ["unavailable", problems, undefined], JSON.stringify(items));
  }
  a.woo.state.products[1].price = "24.999";
  assert.equal((await quote([{ item: "102", quantity: 1 }])).json.problems[0].reason, "no_price");
  const at = async (when: string) => (await quote([{ item: "103", quantity: 1 }], { type: "pickup", when })).json;
  assert.equal((await at("2027-03-01T12:10:00Z")).problems[0].reason, "too_soon");
  assert.equal((await at("2027-03-01T18:30:00Z")).problems[0].reason, "closed", "18:30 in London");
  assert.equal((await at("2027-03-01T17:30:00Z")).state, "quoteable");
  assert.equal((await quote([{ item: "103", quantity: 1 }], { type: "delivery", postal_code: "E2 7RG" })).json.problems[0].reason, "fulfilment_not_offered");
});
