/** Shopify's products as an order/1 menu, and a basket checked and priced by Shopify itself, in minor units, never rounded. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { searchWords } from "../src/orders.ts";
import { fakeShopify, instance } from "./helpers.ts";

test("menu: active products with their variants, sizes and colours, stock, photos and collections", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["USD", true, false, undefined]);
  assert.deepEqual(m.categories, [{ id: "413", name: "Bags" }, { id: "412", name: "Jackets", image_url: "https://cdn.shopify.example/s/files/jackets.jpg" }]);
  assert.deepEqual(m.items.map((i: { name: string }) => i.name), ["Canvas tote", "Linen blazer", "Linen socks", "Odd price"], "by title; a draft product is not on offer");
  const [tote, blazer, socks, odd] = m.items;
  assert.deepEqual(blazer, {
    id: "8001", name: "Linen blazer", description: "Unlined, washed linen.", category_ids: ["412"], price: 12900, available: true, variant_required: true,
    image_urls: ["https://cdn.shopify.example/s/files/blazer.jpg", "https://cdn.shopify.example/s/files/blazer-back.jpg"], option_groups: [],
    variants: [
      { id: "44001", name: "Black / M", price: 12900, available: true, stock: 3, sku: "SKU-44001", image_url: "https://cdn.shopify.example/s/files/blazer-black.jpg", attributes: [{ name: "Colour", value: "Black" }, { name: "Size", value: "M" }] },
      { id: "44002", name: "Black / L", price: 13900, available: false, stock: 0, sku: "SKU-44002", attributes: [{ name: "Colour", value: "Black" }, { name: "Size", value: "L" }] },
      { id: "44003", name: "Navy / M", price: 12900, available: true, sku: "SKU-44003", attributes: [{ name: "Colour", value: "Navy" }, { name: "Size", value: "M" }] },
    ],
  });
  assert.deepEqual(tote, { id: "8002", name: "Canvas tote", category_ids: ["413"], image_urls: ["https://cdn.shopify.example/s/files/tote.jpg"], option_groups: [], price: 2450, available: true }, "the only variant is the item; not tracked: no stock");
  assert.deepEqual([socks.price, socks.stock, socks.sku, socks.variants], [900, 5, "SKU-44040", undefined]);
  assert.equal(odd.price, null, "10.005 USD is not an amount in cents: no price, never a rounded one");
  assert.equal((blazer as { allergens?: unknown }).allergens, undefined, "none claimed");
});

test("menu: a search and a collection ask Shopify itself; a large catalog says it is truncated", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("GET", "/v1/menu?q=linen%20blazer", { token });
  assert.deepEqual(q.json.items.map((i: { id: string }) => i.id), ["8001"]);
  assert.equal(a.shopify.calls.at(-1)!.variables.query, "status:active linen blazer");
  const c = await a.bizplug.call("GET", "/v1/menu?category=413", { token });
  assert.deepEqual(c.json.items.map((i: { id: string }) => i.id), ["8002"]);
  assert.equal(a.shopify.calls.at(-1)!.variables.query, "status:active collection_id:413");
  assert.equal((await a.bizplug.call("GET", "/v1/menu?category=x:1", { token })).status, 400);
  assert.equal(searchWords('title:"x" OR (vendor:y) sku:*'), "title x vendor y sku", "words only: no field names or operators reach Shopify's search");

  const big = fakeShopify({ now: a.time.now });
  const base = big.state.products[1];
  big.state.products = Array.from({ length: 130 }, (_, i) => ({ ...base, id: `gid://shopify/Product/${9000 + i}`, title: `Tote ${String(i).padStart(3, "0")}`, variants: base.variants.map((v: { id: string }) => ({ ...v, id: `gid://shopify/ProductVariant/${70000 + i}` })) }));
  const b = instance({ shopify: big, time: a.time });
  const t = await b.connect();
  const m = (await b.bizplug.call("GET", "/v1/menu", { token: t })).json;
  assert.deepEqual([m.items.length, m.truncated], [100, true]);
  assert.equal(big.calls.filter((x) => x.op === "Menu").length, 4, "four pages of 25");
});

test("money: each currency in its own minor unit, exactly; a tax-inclusive shop says so", async () => {
  for (const [currency, price, minor] of [["JPY", "15000.0", 15000], ["KWD", "12.345", 12345], ["KWD", "12.3456", null], ["EUR", "129", 12900], ["BHD", "1.5", 1500]] as const) {
    const s = fakeShopify();
    s.state.shop.currencyCode = currency;
    s.state.products[1].variants[0].price = price;
    const a = instance({ shopify: s });
    const token = await a.connect();
    const tote = (await a.bizplug.call("GET", "/v1/menu", { token })).json.items.find((i: { id: string }) => i.id === "8002");
    assert.equal(tote.price, minor, `${price} ${currency}`);
  }
  const uk = fakeShopify();
  Object.assign(uk.state.shop, { currencyCode: "GBP", taxesIncluded: true, ianaTimezone: "Europe/London" });
  const a = instance({ shopify: uk });
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).json.prices_include_tax, true);
  const loc = (await a.bizplug.call("GET", "/v1/location", { token })).json;
  assert.deepEqual([loc.currency, loc.timezone], ["GBP", "Europe/London"]);
});

const BASKET = { items: [{ item: "8001", variant: "44001", quantity: 2 }, { item: "8002", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

test("quote, prices before tax (New York): Shopify's sales taxes are added, line by line, and signed", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(r.json.state, "quoteable", r.text);
  const offer = r.json.offer.offer;
  assert.deepEqual(payloadOf(r.json.offer.signature.jws), offer);
  assert.deepEqual(offer.lines, [
    { item: "8001", variant: "44001", name: "Linen blazer (Black / M)", options: [], quantity: 2, unit_price: 12900, total: 25800 },
    { item: "8002", name: "Canvas tote", options: [], quantity: 1, unit_price: 2450, total: 2450 },
  ]);
  // 4 % of 258.00 and of 24.50 is 10.32 + 0.98; 4.5 % is 11.61 + 1.1025, rounded by Shopify per line to 1.10.
  assert.deepEqual(offer.price, {
    currency: "USD", minor_unit: true, exact: true, tax_included: false, subtotal: 28250, charges: [], discounts: [],
    taxes: [{ label: "NY State Tax 4%", rate: 4, amount: 1130, included: false }, { label: "New York City Tax 4.5%", rate: 4.5, amount: 1271, included: false }],
    total: 30651,
  });
  assert.deepEqual(offer.fulfilment, { type: "pickup", when: "asap", ready_at: "2027-03-01T15:30:00Z" });
  assert.deepEqual(offer.ordering, { methods: ["host_confirms"], payment: "at_restaurant" });
  const calc = a.shopify.calls.find((c) => c.op === "Calc")!.variables.input;
  assert.deepEqual(calc.lineItems, [{ variantId: "gid://shopify/ProductVariant/44001", quantity: 2 }, { variantId: "gid://shopify/ProductVariant/44010", quantity: 1 }]);
  assert.deepEqual([calc.acceptAutomaticDiscounts, calc.shippingLine.title, calc.shippingAddress.city, calc.shippingAddress.provinceCode], [false, "Pickup in store", "New York", "NY"], "taxed where it is picked up");
  assert.equal(a.shopify.state.drafts.size, 0, "a calculation creates nothing");
});

test("quote, prices with VAT (UK): the total is the prices, the VAT in it shown for information", async () => {
  const s = fakeShopify();
  Object.assign(s.state.shop, { currencyCode: "GBP", taxesIncluded: true, ianaTimezone: "Europe/London" });
  const a = instance({ shopify: s });
  const token = await a.connect({ pickup_hours: "" });
  const offer = (await a.bizplug.call("POST", "/v1/quote", { token, body: BASKET })).json.offer.offer;
  // 20/120 of 258.00 is 43.00, of 24.50 is 4.0833, rounded to 4.08.
  assert.deepEqual(offer.price, { currency: "GBP", minor_unit: true, exact: true, tax_included: true, subtotal: 28250, charges: [], discounts: [], taxes: [{ label: "VAT 20%", rate: 20, amount: 4708, included: true }], total: 28250 });
});

test("quote: what cannot be ordered as asked says why, line by line, and signs nothing", async () => {
  const a = instance();
  const token = await a.connect();
  const quote = (items: unknown[], fulfilment: unknown = { type: "pickup", when: "asap" }) => a.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } });
  const cases: [unknown[], unknown[]][] = [
    [[{ item: "9999", quantity: 1 }], [{ line: 0, item: "9999", reason: "unknown_item" }]],
    [[{ item: "8004", quantity: 1 }], [{ line: 0, item: "8004", reason: "unknown_item" }]],
    [[{ item: "abc", quantity: 1 }], [{ line: 0, item: "abc", reason: "unknown_item" }]],
    [[{ item: "8001", quantity: 1 }], [{ line: 0, item: "8001", reason: "variant_required" }]],
    [[{ item: "8001", variant: "44040", quantity: 1 }], [{ line: 0, item: "8001", reason: "unknown_option" }]],
    [[{ item: "8002", options: ["gift-wrap"], quantity: 1 }], [{ line: 0, item: "8002", reason: "unknown_option" }]],
    [[{ item: "8001", variant: "44002", quantity: 1 }], [{ line: 0, item: "8001", reason: "sold_out" }]],
    [[{ item: "8001", variant: "44001", quantity: 4 }], [{ line: 0, item: "8001", reason: "insufficient_stock", stock: 3 }]],
    [[{ item: "8005", quantity: 3 }, { item: "8002", quantity: 1 }, { item: "8005", quantity: 3 }], [{ line: 0, item: "8005", reason: "insufficient_stock", stock: 5 }, { line: 2, item: "8005", reason: "insufficient_stock", stock: 5 }]],
    [[{ item: "8003", quantity: 1 }], [{ line: 0, item: "8003", reason: "no_price" }]],
  ];
  for (const [items, problems] of cases) {
    const r = await quote(items);
    assert.deepEqual([r.json.state, r.json.problems, r.json.offer], ["unavailable", problems, undefined], JSON.stringify(items));
  }
  assert.equal((await quote([{ item: "8001", variant: "44003", quantity: 50 }])).json.state, "quoteable", "sold beyond its stock (CONTINUE): no limit");
  const at = async (when: string) => (await quote([{ item: "8002", quantity: 1 }], { type: "pickup", when })).json;
  assert.equal((await at("2027-03-01T15:10:00Z")).problems[0].reason, "too_soon");
  assert.equal((await at("2027-03-01T23:30:00Z")).state, "quoteable", "18:30 in New York");
  assert.equal((await at("2027-03-02T01:00:00Z")).problems[0].reason, "closed", "20:00 in New York");
  assert.equal((await at("2027-03-07T15:00:00Z")).problems[0].reason, "closed", "a Sunday");
  assert.equal((await quote([{ item: "8002", quantity: 1 }], { type: "delivery", postal_code: "10013" })).json.problems[0].reason, "fulfilment_not_offered");
});

test("quote: when Shopify does not calculate, or its figures do not add up, the answer is unknown", async () => {
  const a = instance();
  const token = await a.connect();
  const quote = () => a.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  a.shopify.fail(200, (c) => c.op === "Calc", 1, { data: { draftOrderCalculate: { calculatedDraftOrder: null, userErrors: [{ field: ["lineItems"], message: "Variant is not available" }] } } });
  assert.deepEqual([(await quote()).json.state, (await quote()).json.state], ["unknown", "quoteable"]);
  a.shopify.fail(200, (c) => c.op === "Calc", 1, { data: { draftOrderCalculate: { calculatedDraftOrder: { currencyCode: "USD", taxesIncluded: false, subtotalPriceSet: { shopMoney: { amount: "282.5", currencyCode: "USD" } }, totalTaxSet: { shopMoney: { amount: "24.01", currencyCode: "USD" } }, totalDiscountsSet: { shopMoney: { amount: "0.0", currencyCode: "USD" } }, totalShippingPriceSet: { shopMoney: { amount: "0.0", currencyCode: "USD" } }, totalPriceSet: { shopMoney: { amount: "300.00", currencyCode: "USD" } }, taxLines: [] }, userErrors: [] } } });
  assert.match((await quote()).json.reason, /does not add up/);
  a.shopify.fail(200, (c) => c.op === "Calc", 1, { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] });
  assert.deepEqual([(await quote()).status, (await quote()).json.state], [503, "quoteable"]);
});
