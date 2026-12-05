/** Odoo's products as an order/1 menu, and a basket priced and taxed as Odoo does, in minor units, never rounded. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { checkBasket, taxesOf } from "../src/catalog.ts";
import { searchWords } from "../src/orders.ts";
import { fakeOdoo, instance } from "./helpers.ts";

test("menu: saleable products by template, variants with their attributes and SKU, categories, tax included", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["EUR", true, true, undefined]);
  assert.deepEqual(m.categories, [{ id: "6", name: "Bags" }, { id: "7", name: "Bakery" }, { id: "5", name: "Jackets" }]);
  assert.deepEqual(m.items.map((i: { name: string }) => i.name), ["Canvas tote", "Linen blazer", "Odd price", "Sourdough loaf"], "not saleable or archived: not on offer");
  const [tote, blazer, odd, loaf] = m.items;
  assert.deepEqual(blazer, {
    id: "20", name: "Linen blazer", description: "Unlined, washed linen.", category_ids: ["5"], image_urls: [], option_groups: [], price: 12900, available: true, variant_required: true,
    variants: [
      { id: "201", name: "Black / M", price: 12900, available: true, sku: "LB-BLK-M", attributes: [{ name: "Colour", value: "Black" }, { name: "Size", value: "M" }] },
      { id: "202", name: "Black / L", price: 13900, available: true, sku: "LB-BLK-L", attributes: [{ name: "Colour", value: "Black" }, { name: "Size", value: "L" }] },
      { id: "203", name: "Navy / M", price: 12900, available: true, attributes: [{ name: "Colour", value: "Navy" }, { name: "Size", value: "M" }] },
    ],
  });
  assert.deepEqual(tote, { id: "21", name: "Canvas tote", category_ids: ["6"], image_urls: [], option_groups: [], price: 2450, tax_rate: 22, available: true }, "another company's tax is not this company's");
  assert.deepEqual([odd.price, odd.available], [null, false], "10.005 EUR is not an amount in cents: no price, never a rounded one");
  assert.deepEqual([loaf.price, loaf.tax_rate], [320, 10]);
  assert.equal(blazer.stock, undefined, "Odoo's sales orders do not stop at zero stock: no stock claimed");
});

test("menu: a search and a category ask Odoo itself; more products than read says truncated", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("GET", "/v1/menu?q=blazer", { token });
  assert.deepEqual(q.json.items.map((i: { id: string }) => i.id), ["20"]);
  assert.deepEqual(a.odoo.calls.find((c) => c.method === "search_read" && c.model === "product.product" && JSON.stringify(c.params.domain).includes("ilike"))!.params.domain.slice(-3), ["|", ["name", "ilike", "blazer"], ["default_code", "ilike", "blazer"]]);
  const c = await a.bizplug.call("GET", "/v1/menu?category=7", { token });
  assert.deepEqual(c.json.items.map((i: { id: string }) => i.id), ["25"]);
  assert.equal((await a.bizplug.call("GET", "/v1/menu?category=x", { token })).status, 400);
  assert.equal(searchWords("50% off_x\\"), "50 off x");

  const big = fakeOdoo({ now: a.time.now });
  const base = big.state.products[3];
  big.state.products = Array.from({ length: 1005 }, (_, i) => ({ ...base, id: 5000 + i, name: `Tote ${String(i).padStart(4, "0")}`, product_tmpl_id: [9000 + i, "Tote"] }));
  const b = instance({ odoo: big, time: a.time });
  const t = await b.connect();
  const m = (await b.bizplug.call("GET", "/v1/menu", { token: t })).json;
  assert.deepEqual([m.items.length, m.truncated], [500, true]);
});

test("menu: a fixed, group or chained tax, or a mix of included and added taxes, gives no price rather than a guess", async () => {
  const s = fakeOdoo();
  s.state.taxes[1].amount_type = "fixed";
  s.state.taxes.push({ id: 4, name: "Sales tax 8.875%", amount_type: "percent", amount: 8.875, price_include: false, include_base_amount: false, company_id: [1, "Linen & Co"] });
  s.state.products[0].taxes_id = [4];
  const a = instance({ odoo: s });
  const token = await a.connect();
  const m = (await a.bizplug.call("GET", "/v1/menu", { token })).json;
  const by = (id: string) => m.items.find((i: { id: string }) => i.id === id);
  assert.equal(m.prices_include_tax, true);
  assert.equal(by("25").price, null, "a fixed tax");
  assert.deepEqual(by("20").variants.map((v: { price: number | null }) => v.price), [null, 13900, 12900], "a variant taxed the other way than the menu says");
});

test("quote: Odoo's prices with the VAT they include, per rate, signed and verified against the key set", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("POST", "/v1/quote", { token, body: { items: [{ item: "20", variant: "201", quantity: 2 }, { item: "21", quantity: 1 }, { item: "25", quantity: 3 }], fulfilment: { type: "pickup", when: "asap" } } });
  assert.equal(q.json.state, "quoteable", q.text);
  const offer = q.json.offer.offer;
  assert.deepEqual(payloadOf(q.json.offer.signature.jws), offer);
  assert.deepEqual(offer.lines, [
    { item: "20", variant: "201", name: "Linen blazer (Black / M)", options: [], quantity: 2, unit_price: 12900, total: 25800, tax_rate: 22 },
    { item: "21", name: "Canvas tote", options: [], quantity: 1, unit_price: 2450, total: 2450, tax_rate: 22 },
    { item: "25", name: "Sourdough loaf", options: [], quantity: 3, unit_price: 320, total: 960, tax_rate: 10 },
  ]);
  assert.deepEqual(offer.price, {
    currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 29210, charges: [], discounts: [],
    taxes: [{ label: "22%", rate: 22, amount: 5094, included: true }, { label: "10%", rate: 10, amount: 87, included: true }], total: 29210,
  });
  assert.deepEqual(offer.fulfilment, { type: "pickup", when: "asap", ready_at: "2027-03-01T09:30:00Z" });
  assert.equal(a.odoo.state.orders.length, 0, "a quote makes nothing in Odoo");
});

test("quote: added sales taxes, rounded per line or once over the order as the company is set", () => {
  const tax = { mode: "excluded" as const, taxes: [{ id: 4, name: "Sales tax", rate: 8.875, per: 88750n }] };
  const line = (total: number) => ({ item: "1", name: "x", options: [] as [], quantity: 1, unit_price: total, total, productId: 1, description: "x", mode: tax });
  const lines = [line(1005), line(1005), line(1005)]; // 89.19375 cents of tax each
  assert.deepEqual(taxesOf(lines, "round_per_line"), { included: false, taxes: [{ label: "Sales tax", rate: 8.875, amount: 267, included: false }], total: 3282 });
  assert.deepEqual(taxesOf(lines, "round_globally"), { included: false, taxes: [{ label: "Sales tax", rate: 8.875, amount: 268, included: false }], total: 3283 });
  const incl = { ...line(100), mode: { mode: "included" as const, taxes: [{ id: 1, name: "VAT", rate: 22, per: 220000n }] } };
  assert.equal(taxesOf([lines[0], incl], "round_per_line"), null, "included and added in one basket");
});

test("quote: the problems per line, so the assistant can change the basket", async () => {
  const a = instance();
  const token = await a.connect();
  const quote = (items: unknown[], fulfilment: unknown = { type: "pickup", when: "asap" }) => a.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } });
  const r = await quote([{ item: "20", quantity: 1 }, { item: "21", variant: "999", quantity: 1 }, { item: "22", quantity: 1 }, { item: "23", quantity: 1 }, { item: "21", options: ["x"], quantity: 1 }, { item: "abc", quantity: 1 }]);
  assert.equal(r.json.state, "unavailable");
  assert.deepEqual(r.json.problems.map((p: { reason: string }) => p.reason), ["variant_required", "unknown_option", "no_price", "unknown_item", "unknown_option", "unknown_item"]);
  assert.deepEqual((await quote([{ item: "21", quantity: 1 }], { type: "delivery", when: "asap", postal_code: "20121" })).json.problems, [{ reason: "fulfilment_not_offered" }]);
  assert.deepEqual((await quote([{ item: "21", quantity: 1 }], { type: "pickup", when: "2027-03-01T09:10:00Z" })).json.problems, [{ reason: "too_soon" }]);
  assert.deepEqual((await quote([{ item: "21", quantity: 1 }], { type: "pickup", when: "2027-03-07T12:00:00Z" })).json.problems, [{ reason: "closed" }], "Sunday");
  a.odoo.state.companies[0].tax_calculation_rounding_method = "something_new";
  assert.equal((await quote([{ item: "21", quantity: 1 }])).json.state, "unknown", "a rounding this adapter does not know: no price");
});

test("money: the company's currency in its own minor unit, exactly", () => {
  const p = { id: 1, name: "Dates", product_tmpl_id: [1, "Dates"] as [number, string], lst_price: 1.255, taxes_id: [], product_template_variant_value_ids: [] };
  const basket = { items: [{ item: "1", options: [], quantity: 2 }], fulfilment: { type: "pickup" as const, when: "asap" } };
  const kwd = checkBasket([p], new Map(), new Map(), 1, basket, "KWD");
  assert.ok(kwd.ok && kwd.subtotal === 2510);
  assert.deepEqual(checkBasket([p], new Map(), new Map(), 1, basket, "EUR"), { ok: false, problems: [{ line: 0, item: "1", reason: "no_price" }] });
});
