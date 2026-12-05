/** Foodics products and modifiers as an order/1 menu for one branch, and a basket priced by Foodics itself, in minor units, never rounded. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { fakeFoodics, instance } from "./helpers.ts";

const basket = (items: unknown[], when = "asap") => ({ items, fulfilment: { type: "pickup", when } });

test("menu: the branch's products, prices and stock, modifiers as option groups, categories", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["SAR", true, true, undefined]);
  assert.deepEqual(m.categories, [{ id: "c2b2-drinks", name: "Hot drinks" }, { id: "c1a1-sandwiches", name: "Sandwiches", image_url: "https://foodics-console.example/images/sandwiches.jpg" }, { id: "c3c3-sweets", name: "Sweets" }]);
  assert.deepEqual(m.items.map((i: { id: string }) => i.id), ["p-coffee", "p-odd", "p-shawarma", "p-sauces", "p-kunafa", "p-dates"], "inactive, and inactive at this branch, are not on offer");
  const byId = Object.fromEntries(m.items.map((i: { id: string }) => [i.id, i]));
  assert.deepEqual(byId["p-shawarma"], {
    id: "p-shawarma", name: "Chicken shawarma", description: "Garlic, pickles, fries.", category_ids: ["c1a1-sandwiches"], price: 1900, image_urls: ["https://foodics-console.example/images/shawarma.jpeg"], available: true, sku: "sku-p-shawarma",
    option_groups: [{ id: "m-extras", name: "Extras", min: 0, max: 2, options: [{ id: "o-garlic", name: "Garlic sauce", price: 0, default: false }, { id: "o-cheese", name: "Extra cheese", price: 300, default: false }] }],
  }, "the branch's own price; an excluded option and one out of stock are left out");
  assert.deepEqual(byId["p-coffee"].option_groups, [{ id: "m-size", name: "Size", min: 1, max: 1, options: [{ id: "o-small", name: "Small", price: 0, default: true }, { id: "o-large", name: "Large", price: 400, default: false }] }]);
  assert.equal(byId["p-coffee"].price, 1250);
  assert.deepEqual([byId["p-kunafa"].available, byId["p-kunafa"].price], [false, 2200], "out of stock at this branch");
  assert.equal(byId["p-dates"].price, null, "sold by weight: no price");
  assert.equal(byId["p-odd"].price, null, "10.005 SAR is not an amount in halalas: no price, never a rounded one");
  assert.equal(byId["p-sauces"].available, false, "free options: which are free is not documented, so not quoted");
  assert.equal(byId["p-shawarma"].allergens, undefined);
  const products = a.foodics.calls.find((c) => c.path === "/products")!;
  assert.equal(products.query.get("include"), "category,branches,modifiers.options.branches");
  assert.equal(products.query.get("filter[is_active]"), "true");
});

test("menu: a search and a category narrow it; a menu group limits it; more than 500 products is truncated", async () => {
  const a = instance();
  const token = await a.connect();
  assert.deepEqual((await a.bizplug.call("GET", "/v1/menu?q=shawarma", { token })).json.items.map((i: { id: string }) => i.id), ["p-shawarma"]);
  assert.deepEqual((await a.bizplug.call("GET", "/v1/menu?category=c3c3-sweets", { token })).json.items.map((i: { id: string }) => i.id), ["p-kunafa", "p-dates"]);
  assert.equal((await a.bizplug.call("GET", "/v1/menu?category=a%20b", { token })).status, 400);

  a.foodics.state.products[0].groups = ["g-online"];
  const g = await a.connect({ menu_group_id: "g-online" });
  assert.deepEqual((await a.bizplug.call("GET", "/v1/menu", { token: g })).json.items.map((i: { id: string }) => i.id), ["p-shawarma"]);

  const big = fakeFoodics({ now: a.time.now });
  const base = big.state.products[1];
  big.state.products = Array.from({ length: 520 }, (_, i) => ({ ...base, id: `p-${i}`, name: `Coffee ${String(i).padStart(3, "0")}` }));
  const b = instance({ foodics: big, time: a.time });
  const m = (await b.bizplug.call("GET", "/v1/menu", { token: await b.connect() })).json;
  assert.deepEqual([m.items.length, m.truncated], [500, true]);
  assert.equal(big.calls.filter((c) => c.path === "/products").length, 10, "ten pages of 50");
});

test("quote: priced from the menu, then by Foodics' orders calculator; VAT included as the business prices", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("POST", "/v1/quote", { token, body: basket([{ item: "p-shawarma", options: ["o-cheese", "o-garlic"], quantity: 2 }, { item: "p-coffee", options: ["o-large"], quantity: 1 }]) });
  assert.equal(q.json.state, "quoteable", q.text);
  const o = q.json.offer.offer;
  assert.deepEqual(payloadOf(q.json.offer.signature.jws), o);
  assert.deepEqual(o.request.items[0].options, ["o-cheese", "o-garlic"]);
  assert.deepEqual(o.lines, [
    { item: "p-shawarma", name: "Chicken shawarma", options: [{ id: "o-cheese", name: "Extra cheese", price: 300 }, { id: "o-garlic", name: "Garlic sauce", price: 0 }], quantity: 2, unit_price: 2200, total: 4400, tax_rate: 15 },
    { item: "p-coffee", name: "Arabic coffee", options: [{ id: "o-large", name: "Large", price: 400 }], quantity: 1, unit_price: 1650, total: 1650, tax_rate: 15 },
  ]);
  assert.deepEqual(o.price, { currency: "SAR", minor_unit: true, exact: true, tax_included: true, subtotal: 6050, charges: [], discounts: [], taxes: [{ label: "Tax 15%", rate: 15, amount: 789, included: true }], total: 6050 });
  assert.deepEqual([o.fulfilment.ready_at, o.ordering], ["2027-03-01T15:20:00Z", { methods: ["host_confirms"], payment: "at_restaurant" }]);
  const calc = a.foodics.calls.find((c) => c.path === "/orders_calculator")!.body;
  assert.equal(calc.type, 2, "pick up");
  assert.deepEqual(calc.products[0], { product_id: "p-shawarma", quantity: 2, unit_price: 19, options: [{ modifier_option_id: "o-cheese", quantity: 2, unit_price: 3 }, { modifier_option_id: "o-garlic", quantity: 2, unit_price: 0 }] });
});

test("quote: tax added and the total rounded as the business's settings say, shown as a charge or a discount", async () => {
  const s = fakeFoodics();
  Object.assign(s.state.settings, { tax_inclusive_pricing: false, final_price_rounding_method: "average", final_price_rounding_level: 0.5 });
  const a = instance({ foodics: s });
  const token = await a.connect();
  const q = await a.bizplug.call("POST", "/v1/quote", { token, body: basket([{ item: "p-coffee", options: ["o-small"], quantity: 1 }]) });
  // 12.50 + 15% = 14.375 (1.875 tax, shown as 1.88), rounded to 14.50.
  assert.deepEqual(q.json.offer.offer.price, { currency: "SAR", minor_unit: true, exact: true, tax_included: false, subtotal: 1250, charges: [{ label: "Rounding", amount: 12 }], discounts: [], taxes: [{ label: "Tax 15%", rate: 15, amount: 188, included: false }], total: 1450 });
  s.state.settings.final_price_rounding_method = "down";
  const down = await a.bizplug.call("POST", "/v1/quote", { token, body: basket([{ item: "p-coffee", options: ["o-small"], quantity: 1 }]) });
  assert.deepEqual([down.json.offer.offer.price.discounts, down.json.offer.offer.price.total], [[{ label: "Rounding", amount: 38 }], 1400]);
});

test("quote: what cannot be ordered as asked says why per line; what Foodics cannot state exactly is unknown", async () => {
  const a = instance();
  const token = await a.connect();
  const ask = async (items: unknown[], when?: string) => (await a.bizplug.call("POST", "/v1/quote", { token, body: basket(items, when) })).json;
  assert.deepEqual((await ask([{ item: "p-nope", quantity: 1 }, { item: "p-kunafa", quantity: 1 }, { item: "p-dates", quantity: 1 }, { item: "p-sauces", quantity: 1 }])).problems, [
    { line: 0, item: "p-nope", reason: "unknown_item" }, { line: 1, item: "p-kunafa", reason: "sold_out" }, { line: 2, item: "p-dates", reason: "no_price" }, { line: 3, item: "p-sauces", reason: "no_price" },
  ]);
  assert.deepEqual((await ask([{ item: "p-coffee", quantity: 1 }])).problems, [{ line: 0, item: "p-coffee", reason: "options_required" }]);
  assert.deepEqual((await ask([{ item: "p-coffee", options: ["o-small", "o-large"], quantity: 1 }])).problems, [{ line: 0, item: "p-coffee", reason: "too_many_options" }]);
  assert.deepEqual((await ask([{ item: "p-shawarma", options: ["o-pickles"], quantity: 1 }])).problems, [{ line: 0, item: "p-shawarma", reason: "unknown_option" }]);
  assert.deepEqual((await ask([{ item: "p-shawarma", quantity: 1 }], "2027-03-01T15:05:00Z")).problems, [{ reason: "too_soon" }]);
  assert.deepEqual((await ask([{ item: "p-shawarma", quantity: 1 }], "2027-03-02T00:30:00Z")).problems, [{ reason: "closed" }], "03:30 in Riyadh");
  const delivery = await a.bizplug.call("POST", "/v1/quote", { token, body: { items: [{ item: "p-shawarma", quantity: 1 }], fulfilment: { type: "delivery", when: "asap", postal_code: "12211" } } });
  assert.deepEqual(delivery.json.problems, [{ reason: "fulfilment_not_offered" }]);
  a.foodics.fail(200, (c) => c.path === "/orders_calculator", 1, { data: { products: [{ product_id: "p-shawarma", total_price: 19 }], total_price: 19.001 } });
  assert.deepEqual(await ask([{ item: "p-shawarma", quantity: 1 }]), { state: "unknown", reason: "Foodics' total could not be read exactly." });
  a.foodics.fail(200, (c) => c.path === "/orders_calculator", 1, { data: { products: [{ product_id: "p-shawarma", total_price: 21 }], total_price: 21 } });
  assert.match((await ask([{ item: "p-shawarma", quantity: 1 }])).reason, /priced a line differently/);
  a.foodics.fail(422, (c) => c.path === "/orders_calculator", 1, { message: "The given data was invalid.", errors: {} });
  assert.equal((await ask([{ item: "p-shawarma", quantity: 1 }])).state, "unknown");
});

test("money: each currency in its own minor unit, exactly", async () => {
  for (const [currency, price, minor] of [["KWD", 1.25, 1250], ["BHD", 0.5, 500], ["QAR", 18, 1800], ["AED", 12.75, 1275]] as const) {
    const s = fakeFoodics();
    s.state.settings.business_currency = currency;
    s.state.products[1].price = price;
    const a = instance({ foodics: s });
    const token = await a.connect();
    const item = (await a.bizplug.call("GET", "/v1/menu", { token })).json.items.find((i: { id: string }) => i.id === "p-coffee");
    assert.equal(item.price, minor, currency);
    const q = await a.bizplug.call("POST", "/v1/quote", { token, body: basket([{ item: "p-coffee", options: ["o-small"], quantity: 2 }]) });
    assert.equal(q.json.offer.offer.price.total, minor * 2, currency);
  }
});
